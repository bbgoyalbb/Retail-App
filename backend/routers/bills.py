"""
Bills router.
"""
import asyncio
from fastapi import APIRouter, HTTPException, Query, Depends, Request
from typing import Optional, List, Dict, Any
from datetime import datetime, timezone, date, timedelta
import uuid
import re
import logging
logger = logging.getLogger(__name__)
from bson import ObjectId
from pymongo.errors import DuplicateKeyError
from motor.motor_asyncio import AsyncIOMotorDatabase
from .deps import get_db, get_current_user_dep, warn_if_capped
from data_quality import round_money, determine_payment_status, build_payment_mode_label
import auth as auth_module
from auth import audit_log
from .models import ADDON_ITEMS, ARTICLE_TYPES, BillLineItem, CreateBillRequest, PAYMENT_MODES, TAILORING_RATES, merge_settings, validate_date
from .settlements import _distribute_by_pending
from constants import TAILORING_STATUS, EMBROIDERY_STATUS, tailoring_status_values, embroidery_status_values

router = APIRouter()

# ==========================================
# DASHBOARD
# ==========================================

@router.get("/dashboard")
async def get_dashboard(db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    _ns = {"$not": {"$regex": "^Settled"}}

    # Build 7-day date list for trend
    days = [(date.today() - timedelta(days=i)).isoformat() for i in range(6, -1, -1)]

    today = date.today().isoformat()

    # Single $facet aggregation covers all pending sums, status counts, revenue, trend — 1 DB round trip
    _nc = {"$ne": True}  # not cancelled
    _if0 = lambda f: {"$ifNull": [f"${f}", 0]}  # noqa: E731
    _recv_add = {"$add": [_if0("fabric_received"), _if0("tailoring_received"), _if0("embroidery_received"), _if0("addon_received")]}
    _amt_add  = {"$add": [_if0("fabric_amount"), _if0("tailoring_amount"), _if0("embroidery_amount"), _if0("addon_amount")]}
    facet_pipeline = [{"$match": {"cancelled": _nc}}, {"$facet": {
        "fab_pending":  [{"$match": {"fabric_amount":     {"$ne": 0}, "fabric_pay_mode":     _ns}}, {"$group": {"_id": None, "t": {"$sum": "$fabric_pending"}}}],
        "tail_pending": [{"$match": {"tailoring_amount":  {"$ne": 0}, "tailoring_pay_mode":  _ns}}, {"$group": {"_id": None, "t": {"$sum": "$tailoring_pending"}}}],
        "emb_pending":  [{"$match": {"embroidery_amount": {"$ne": 0}, "embroidery_pay_mode": _ns}}, {"$group": {"_id": None, "t": {"$sum": "$embroidery_pending"}}}],
        "addon_pending":[{"$match": {"addon_amount":      {"$ne": 0}, "addon_pay_mode":      _ns}}, {"$group": {"_id": None, "t": {"$sum": "$addon_pending"}}}],
        "revenue":      [{"$group": {"_id": None, "t": {"$sum": _recv_add}}}],
        "tail_pend_ct": [{"$match": {"tailoring_status": {"$in": tailoring_status_values("Pending")}}},     {"$count": "n"}],
        "tail_stit_ct": [{"$match": {"tailoring_status": {"$in": tailoring_status_values("Stitched")}}},    {"$count": "n"}],
        "emb_req_ct":   [{"$match": {"embroidery_status": {"$in": embroidery_status_values("Required")}}},   {"$count": "n"}],
        "emb_prog_ct":  [{"$match": {"embroidery_status": {"$in": embroidery_status_values("In Progress")}}},{"$count": "n"}],
        "trend":        [{"$match": {"date": {"$in": days}}}, {"$group": {"_id": "$date", "t": {"$sum": _recv_add}}}],
        "customers":    [{"$group": {"_id": "$name"}}],
        "total_ct":     [{"$count": "n"}],
        "today_refs":   [{"$match": {"date": today}}, {"$group": {"_id": "$ref"}}],
        "today_collected_items": [{"$match": {"date": today}}, {"$group": {"_id": None,
            "t": {"$sum": _recv_add}
        }}],
        "overdue_orders": [{"$match": {"delivery_date": {"$lt": today, "$gt": ""}, "tailoring_status": {"$in": tailoring_status_values(["Pending", "Stitched"])}}}, {"$count": "n"}],
    }}]

    cutoff_90d = (date.today() - timedelta(days=90)).isoformat()
    pipeline_recent = [
        {"$match": {"date": {"$gte": cutoff_90d}}},  # use date index; covers any real "recent" scenario
        {"$sort": {"date": -1, "_id": -1}},
        {"$group": {
            "_id": "$ref",
            "date":       {"$first": "$date"},
            "name":       {"$first": "$name"},
            "total":      {"$sum": _amt_add},
            "item_count": {"$sum": 1},
        }},
        {"$sort": {"date": -1}},
        {"$limit": 10},
        {"$project": {"_id": 0, "ref": "$_id", "date": 1, "name": 1, "total": 1, "item_count": 1}},
    ]
    pipeline_adv = [{"$facet": {
        "total_ct":  [{"$count": "n"}],
        "total_amt": [{"$group": {"_id": None, "t": {"$sum": "$amount"}}}],
    }}]

    pipeline_today_adv = [{
        "$match": {"date": today, "amount": {"$gt": 0}}
    }, {
        "$group": {"_id": None, "t": {"$sum": "$amount"}}
    }]

    # Run all aggregations concurrently
    facet_res, recent_items, adv_res, today_adv_res = await asyncio.gather(
        db.items.aggregate(facet_pipeline, hint="cancelled_1").to_list(1),
        db.items.aggregate(pipeline_recent).to_list(10),
        db.advances.aggregate(pipeline_adv).to_list(1),
        db.advances.aggregate(pipeline_today_adv).to_list(1),
    )

    f = facet_res[0] if facet_res else {}
    a = adv_res[0] if adv_res else {}

    trend_map = {r["_id"]: r["t"] for r in f.get("trend", [])}
    trend_data = [trend_map.get(d, 0) for d in days]

    return {
        "total_items":               f["total_ct"][0]["n"]   if f.get("total_ct")     else 0,
        "revenue_trend":             trend_data,
        "total_advances":            a["total_ct"][0]["n"]   if a.get("total_ct")     else 0,
        "fabric_pending_amount":     f["fab_pending"][0]["t"]  if f.get("fab_pending")  else 0,
        "tailoring_pending_amount":  f["tail_pending"][0]["t"] if f.get("tail_pending") else 0,
        "embroidery_pending_amount": f["emb_pending"][0]["t"]  if f.get("emb_pending")  else 0,
        "addon_pending_amount":      f["addon_pending"][0]["t"] if f.get("addon_pending") else 0,
        "tailoring_pending_count":   f["tail_pend_ct"][0]["n"] if f.get("tail_pend_ct") else 0,
        "tailoring_stitched_count":  f["tail_stit_ct"][0]["n"] if f.get("tail_stit_ct") else 0,
        "embroidery_required_count": f["emb_req_ct"][0]["n"]   if f.get("emb_req_ct")   else 0,
        "embroidery_inprogress_count":f["emb_prog_ct"][0]["n"] if f.get("emb_prog_ct")  else 0,
        "unique_customers":          len(f.get("customers", [])),
        "total_revenue":             f["revenue"][0]["t"]       if f.get("revenue")      else 0,
        "total_advances_amount":     a["total_amt"][0]["t"]    if a.get("total_amt")    else 0,
        "today_bills_count":         len(f.get("today_refs", [])),
        "today_collected":           (f["today_collected_items"][0]["t"] if f.get("today_collected_items") else 0) + (today_adv_res[0]["t"] if today_adv_res else 0),
        "overdue_orders_count":      f["overdue_orders"][0]["n"]  if f.get("overdue_orders")  else 0,
        "recent_items":              recent_items,
    }

# ==========================================
# CUSTOMERS
# ==========================================

@router.get("/customers")
async def get_customers(db: AsyncIOMotorDatabase = Depends(get_db), pending_only: bool = False, current_user: dict = Depends(get_current_user_dep)):
    _nc = {"$ne": True}
    if pending_only:
        _ns = {"$not": {"$regex": "^Settled"}}
        pipeline = [
            {"$match": {"cancelled": _nc, "$or": [
                {"fabric_amount": {"$ne": 0}, "fabric_pay_mode": _ns},
                {"tailoring_amount": {"$ne": 0}, "tailoring_pay_mode": _ns},
                {"embroidery_amount": {"$ne": 0}, "embroidery_pay_mode": _ns},
                {"addon_amount": {"$ne": 0}, "addon_pay_mode": _ns},
            ]}},
            {"$group": {"_id": "$name"}},
        ]
        result = await db.items.aggregate(pipeline).to_list(1000)
        return sorted([r["_id"] for r in result if r["_id"] and r["_id"] != "N/A"])
    customers = await db.items.distinct("name", {"cancelled": _nc})
    return sorted([c for c in customers if c and c != "N/A"])

# ==========================================
# ITEMS CRUD
# ==========================================

@router.get("/items")
async def get_items(
    db: AsyncIOMotorDatabase = Depends(get_db),
    name: Optional[str] = None,
    ref: Optional[str] = None,
    refs: Optional[str] = None,  # Comma-separated list of refs
    date: Optional[str] = None,
    tailoring_status: Optional[str] = None,
    embroidery_status: Optional[str] = None,
    order_no: Optional[str] = None,
    limit: int = Query(10000, le=50000),
    skip: int = 0,
    summary: bool = False,
    include_cancelled: bool = False,
    complete_refs: Optional[str] = None,  # Comma-separated list of refs to fetch completely
    current_user: dict = Depends(get_current_user_dep),
):
    query = {}
    if name:
        query["name"] = name
    if ref:
        query["ref"] = ref
    if refs:
        ref_list = [r.strip() for r in refs.split(",") if r.strip()]
        if ref_list:
            query["ref"] = {"$in": ref_list}
    if date:
        query["date"] = date
    if tailoring_status:
        query["tailoring_status"] = tailoring_status
    if embroidery_status:
        query["embroidery_status"] = embroidery_status
    if order_no:
        query["order_no"] = order_no
    if not include_cancelled:
        query["cancelled"] = {"$ne": True}

    # summary=true returns only the fields needed for the ItemsManager grid rows
    projection = {"_id": 1}  # Include _id to extract timestamp for old orders
    if summary:
        for f in ["id", "ref", "name", "date", "order_no", "cancelled",
                  "fabric_amount", "fabric_received", "fabric_pending", "fabric_pay_mode",
                  "tailoring_amount", "tailoring_received", "tailoring_pending", "tailoring_pay_mode",
                  "embroidery_amount", "embroidery_received", "embroidery_pending", "embroidery_pay_mode",
                  "addon_amount", "addon_received", "addon_pending", "addon_pay_mode",
                  "barcode", "price", "qty", "discount",
                  "article_type", "order_no", "delivery_date", "tailoring_status", "embroidery_status",
                  "addon_desc", "karigar"]:
            projection[f] = 1

    # Get paginated results (if limit=0, fetch all)
    if limit == 0:
        paginated_items = await db.items.find(query, projection).sort("date", -1).skip(skip).to_list(length=None)
    else:
        paginated_items = warn_if_capped(await db.items.find(query, projection).sort("date", -1).skip(skip).limit(limit).to_list(limit), limit, "GET /items")

    # Auto-complete: fetch complete data for all refs in paginated results to ensure accurate totals.
    # Skipped when limit=0 — the first query already returned every matching doc, so the
    # merge would re-fetch and return the identical set (wasted full-collection scan).
    refs_in_page = [item["ref"] for item in paginated_items if item.get("ref")]
    if limit != 0 and refs_in_page:
        complete_query = query.copy()
        complete_query["ref"] = {"$in": refs_in_page}
        complete_limit = None if limit == 0 else 2000
        complete_items = await db.items.find(complete_query, projection).sort("date", -1).to_list(complete_limit)

        # Merge: replace any paginated items with complete versions, and add any missing complete items
        complete_ids = {item["id"] for item in complete_items}
        merged_items = complete_items.copy()

        # Add paginated items that are not in the complete set
        for paginated_item in paginated_items:
            if paginated_item["id"] not in complete_ids:
                merged_items.append(paginated_item)

        items = merged_items
    else:
        items = paginated_items

    # Extract creation timestamp from ObjectId for all items
    for item in items:
        if item.get("_id"):
            item["created_at"] = item["_id"].generation_time.isoformat()
        item.pop("_id", None)

    # Skip expensive count_documents when result fits in one page — common case.
    # limit=0 already fetched every match, so len(items) IS the total.
    if limit == 0 or (skip == 0 and len(items) < limit):
        total = len(items)
    else:
        total = await db.items.count_documents(query)
    return {"items": items, "total": total}

@router.get("/items/{item_id}")
async def get_item(item_id: str, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    item = await db.items.find_one({"id": item_id}, {"_id": 0})
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")
    return item

@router.get("/refs")
async def get_refs(db: AsyncIOMotorDatabase = Depends(get_db), name: Optional[str] = None, pending_only: bool = False, current_user: dict = Depends(get_current_user_dep)):
    query = {"cancelled": {"$ne": True}}
    if name:
        query["name"] = name
    if pending_only:
        _ns = {"$not": {"$regex": "^Settled"}}
        query["$or"] = [
            {"fabric_amount": {"$ne": 0}, "fabric_pay_mode": _ns},
            {"tailoring_amount": {"$ne": 0}, "tailoring_pay_mode": _ns},
            {"embroidery_amount": {"$ne": 0}, "embroidery_pay_mode": _ns},
            {"addon_amount": {"$ne": 0}, "addon_pay_mode": _ns},
        ]
    pipeline = [
        {"$match": query},
        {"$group": {"_id": "$ref"}},
        {"$sort": {"_id": -1}}
    ]
    refs = warn_if_capped(await db.items.aggregate(pipeline).to_list(2000), 2000, "GET /bills/refs")
    return [r["_id"] for r in refs if r["_id"] and r["_id"] != "N/A"]

# ==========================================
# NEW BILL
# ==========================================

@router.get("/bills/next-ref")
async def get_next_ref(date: str, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    try:
        validate_date(date, "bill date")
        parts = date.split("-")
        date_suffix = f"{parts[2]}{parts[1]}{parts[0][2:]}"
    except (ValueError, IndexError):
        raise HTTPException(status_code=400, detail="Invalid date format — expected YYYY-MM-DD")
    counter_key = f"bill_seq_{date}"
    counter_doc = await db.counters.find_one({"_id": counter_key})
    if counter_doc:
        current_seq = counter_doc.get("seq", 0)
    else:
        existing_refs = await db.items.distinct("ref", {"date": date})
        current_seq = 0
        for r in existing_refs:
            try:
                current_seq = max(current_seq, int(r.split("/")[0]))
            except (ValueError, IndexError):
                pass
    next_seq = current_seq + 1
    return {"ref": f"{next_seq:02d}/{date_suffix}", "seq": next_seq}


@router.post("/bills")
async def create_bill(req: CreateBillRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    if not req.items:
        raise HTTPException(status_code=400, detail="At least one item is required")

    # Validate dates
    try:
        validate_date(req.date, "bill date")
        validate_date(req.payment_date, "payment date")
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    # Use atomic counter to prevent race conditions on bill ref generation
    try:
        parts = req.date.split("-")
        date_suffix = f"{parts[2]}{parts[1]}{parts[0][2:]}"
    except Exception:
        date_suffix = "000000"

    counter_key = f"bill_seq_{req.date}"

    # If user supplied a custom ref, validate it's not already used and use it directly.
    custom_claimed = False
    if req.custom_ref and req.custom_ref.strip():
        ref = req.custom_ref.strip()
        if await db.items.find_one({"ref": ref}):
            raise HTTPException(status_code=400, detail=f"Reference '{ref}' already exists. Please choose a different one.")
        # Sync counter so next auto-generated ref doesn't collide.
        try:
            custom_seq = int(ref.split("/")[0])
            await db.counters.update_one(
                {"_id": counter_key},
                {"$max": {"seq": custom_seq}},
                upsert=True,
            )
        except (ValueError, IndexError):
            pass
        # Atomically claim the ref — the find_one check above is racy, so two
        # concurrent bills could both pass it. The unique index on bill_refs
        # makes the claim itself the source of truth.
        try:
            await db.bill_refs.insert_one({
                "ref": ref,
                "date": req.date,
                "custom": True,
                "created_at": datetime.now(timezone.utc).isoformat(),
            })
            custom_claimed = True
        except DuplicateKeyError:
            raise HTTPException(status_code=400, detail=f"Reference '{ref}' already exists. Please choose a different one.")
    else:
        # For back-dated bills the counter doc may not exist yet (bills created on
        # the actual date were never written to counters, e.g. Excel imports).
        # Atomically seed the counter to the current DB max seq for that date so
        # the next $inc starts AFTER all existing refs — no collision possible.
        existing_refs = await db.items.distinct("ref", {"date": req.date})
        max_existing_seq = 0
        for r in existing_refs:
            try:
                max_existing_seq = max(max_existing_seq, int(r.split("/")[0]))
            except (ValueError, IndexError):
                pass

        if max_existing_seq > 0:
            await db.counters.update_one(
                {"_id": counter_key},
                {"$max": {"seq": max_existing_seq}},
                upsert=True,
            )

        counter_doc = await db.counters.find_one_and_update(
            {"_id": counter_key},
            {"$inc": {"seq": 1}},
            upsert=True,
            return_document=True
        )
        seq = counter_doc.get("seq", 1) if counter_doc else 1
        ref = f"{seq:02d}/{date_suffix}"

        # Final safety net: if ref still collides keep incrementing (max 20 retries).
        _retries = 0
        while await db.items.find_one({"ref": ref}) and _retries < 20:
            counter_doc = await db.counters.find_one_and_update(
                {"_id": counter_key},
                {"$inc": {"seq": 1}},
                upsert=True,
                return_document=True
            )
            seq = counter_doc.get("seq", 1) if counter_doc else seq + 1
            ref = f"{seq:02d}/{date_suffix}"
            _retries += 1
        if _retries >= 20:
            raise HTTPException(status_code=500, detail="Could not generate a unique bill reference. Please try again.")
    modes_str = ", ".join(req.payment_modes) if req.payment_modes else "Cash"
    tailoring_status = TAILORING_STATUS["Awaiting Order"] if req.needs_tailoring else "N/A"

    # Use the same customizable rates as tailoring assignment — the hardcoded
    # TAILORING_RATES fallback only applies when settings have no entry.
    stored_settings = await db.settings.find_one({"key": "app_settings"}, {"_id": 0})
    tailoring_rates = merge_settings(stored_settings).get("tailoring_rates", {})

    def _rates_for(article_type):
        rate_data = tailoring_rates.get(article_type)
        if isinstance(rate_data, dict):
            return rate_data.get("tailoring", 0), rate_data.get("labour", 0)
        return TAILORING_RATES.get(article_type, (0, 0))

    # Per-item category amounts — needed for totals and for pro-rata
    # distribution of amount_paid across fabric + add-on + tailoring.
    item_calc = []
    for item in req.items:
        at = item.article_type or "N/A"
        tail_amt, labour_amt = _rates_for(at) if at != "N/A" else (0, 0)
        item_calc.append({
            "fabric":    round_money((item.price - item.price * item.discount / 100) * item.qty),
            "addon":     round_money(sum(float(a.get("price") or 0) for a in (item.addons or []))),
            "tailoring": tail_amt,
            "labour":    labour_amt,
        })

    fabric_only_total    = round_money(sum(c["fabric"]    for c in item_calc))
    addon_only_total     = round_money(sum(c["addon"]     for c in item_calc))
    tailoring_only_total = round_money(sum(c["tailoring"] for c in item_calc))
    grand_total = round_money(fabric_only_total + addon_only_total + tailoring_only_total)

    # No hard block: amount_paid may be less than, equal to, or greater than grand_total.
    # Any amount received marks the section as Settled; pending stores the actual difference.

    # Pro-rata shares of amount_paid across every nonzero (item, category)
    # charge, so a settled bill distributes payment over fabric + add-on +
    # tailoring exactly like a settlement would.
    settle_shares = {}
    if req.is_settled and grand_total != 0:
        cells = [(idx, cat, calc[cat])
                 for idx, calc in enumerate(item_calc)
                 for cat in ("fabric", "addon", "tailoring")
                 if calc[cat] != 0]
        shares = _distribute_by_pending([c[2] for c in cells], req.amount_paid)
        settle_shares = {(idx, cat): share for (idx, cat, _), share in zip(cells, shares)}

    items_to_insert = []

    for idx, item in enumerate(req.items):
        item_total = round_money((item.price - item.price * item.discount / 100) * item.qty)

        # Resolve per-item tailoring fields sent from NewBill frontend
        item_article_type  = item.article_type    or "N/A"
        item_order_no      = item.order_no        or "N/A"
        item_delivery_date = item.delivery_date   or "N/A"
        item_emb_status    = item.embroidery_status or "N/A"

        calc = item_calc[idx]

        # Calculate tailoring and labour amounts based on article type
        tail_amt, labour_amt = calc["tailoring"], calc["labour"]

        # If an order_no was already set on the line, tailoring starts as Pending
        item_tailoring_status = TAILORING_STATUS["Pending"] if item_order_no != "N/A" else tailoring_status

        # Resolve addon fields from line item
        item_addons = item.addons or []
        item_addon_amount   = round_money(sum(float(a.get("price") or 0) for a in item_addons))
        item_addon_desc     = ", ".join(a.get("name", "") for a in item_addons) if item_addons else "N/A"
        item_addon_pay_mode = "Pending" if item_addon_amount != 0 else "N/A"  # payment mode, not a status constant
        item_addon_pending  = item_addon_amount if item_addon_amount != 0 else 0

        # is_settled=True with amount_paid=0 must NOT mark fabric as Settled —
        # doing so hides the bill from the Settlements page permanently.
        effective_settled = req.is_settled

        base_doc = {
            "id": str(uuid.uuid4()),
            "date": req.date,
            "name": req.customer_name,
            "ref": ref,
            "barcode": item.barcode,
            "price": item.price,
            "qty": item.qty,
            "discount": item.discount,
            "fabric_amount": item_total,
            "tailoring_status": item_tailoring_status,
            "article_type": item_article_type,
            "order_no": item_order_no,
            "delivery_date": item_delivery_date,
            "tailoring_amount": tail_amt,
            "embroidery_status": item_emb_status,
            "embroidery_amount": 0,
            "addon_desc": item_addon_desc,
            "addon_amount": item_addon_amount,
            "labour_amount": labour_amt,
            "labour_paid": "N/A",
            "labour_pay_date": "N/A",
            "labour_payment_mode": "N/A",
            "tailoring_pay_mode": "Pending" if tail_amt > 0 else "N/A",
            "tailoring_pay_date": "N/A",
            "tailoring_received": 0,
            "tailoring_pending": tail_amt,
            "embroidery_pay_mode": "N/A",
            "embroidery_pay_date": "N/A",
            "embroidery_received": 0,
            "embroidery_pending": 0,
            "karigar": "N/A",
            "emb_labour_amount": 0,
            "emb_labour_paid": "N/A",
            "emb_labour_date": "N/A",
            "emb_labour_payment_mode": "N/A",
            "emb_labour_payment_id": "",
            "labour_payment_id": "",
            "tally_fabric": False,
            "tally_tailoring": False,
            "tally_embroidery": False,
            "tally_addon": False,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }

        if effective_settled:
            # Pro-rata payment across every charged category (fabric + add-on +
            # tailoring) — pending = amount - received keeps the books balanced.
            fab_received   = settle_shares.get((idx, "fabric"),    0.0)
            addon_received = settle_shares.get((idx, "addon"),     0.0)
            tail_received  = settle_shares.get((idx, "tailoring"), 0.0)

            doc = {
                **base_doc,
                "fabric_pay_mode": f"Settled - {modes_str}",
                "fabric_pay_date": req.payment_date,
                "fabric_pending": round_money(item_total - fab_received),
                "fabric_received": fab_received,
                "addon_pay_mode": f"Settled - {modes_str}" if item_addon_amount != 0 else "N/A",
                "addon_pay_date": req.payment_date if item_addon_amount != 0 else "N/A",
                "addon_received": addon_received,
                "addon_pending": round_money(item_addon_amount - addon_received),
                "tailoring_pay_mode": f"Settled - {modes_str}" if tail_amt != 0 else base_doc["tailoring_pay_mode"],
                "tailoring_pay_date": req.payment_date if tail_amt != 0 else base_doc["tailoring_pay_date"],
                "tailoring_received": tail_received,
                "tailoring_pending": round_money(tail_amt - tail_received),
            }
        else:
            doc = {
                **base_doc,
                "fabric_pay_mode": "Pending",
                "fabric_pay_date": "N/A",
                "fabric_pending": item_total,
                "fabric_received": 0,
                "addon_pay_mode": item_addon_pay_mode,
                "addon_pay_date": "N/A",
                "addon_received": 0,
                "addon_pending": item_addon_pending,
            }

        items_to_insert.append(doc)

    if items_to_insert:
        try:
            await db.items.insert_many(items_to_insert)
        except Exception:
            # Release the custom-ref claim so a failed bill doesn't burn the ref.
            if custom_claimed:
                await db.bill_refs.delete_one({"ref": ref})
            raise

    # != 0: a negative amount_paid is a refund paid out at billing — it must be
    # recorded as a (negative) advance or the money-out would be invisible.
    if not req.is_settled and req.amount_paid != 0:
        adv = {
            "id": str(uuid.uuid4()),
            "date": req.payment_date,
            "name": req.customer_name,
            "ref": ref,
            "amount": req.amount_paid,
            "mode": modes_str,
            "tally": False,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        await db.advances.insert_one(adv)

    await audit_log(db, "create", current_user, "bill", ref, {"customer": req.customer_name, "items": len(items_to_insert), "total": grand_total})
    return {"message": "Bill created", "ref": ref, "items_count": len(items_to_insert), "grand_total": grand_total}

# ==========================================
# TAILORING ORDERS
# ==========================================

