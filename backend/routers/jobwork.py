"""
Jobwork router.
"""
import asyncio
import logging
logger = logging.getLogger(__name__)
from fastapi import APIRouter, HTTPException, Query, Depends, Request
from typing import Optional, List, Dict, Any
from datetime import datetime, timezone, date
import uuid
import re
from pymongo import UpdateOne
from .deps import get_db, get_current_user_dep, warn_if_capped
from data_quality import round_money, determine_payment_status, build_payment_mode_label
import auth as auth_module
from auth import audit_log
from motor.motor_asyncio import AsyncIOMotorDatabase
from .models import AddOnRequest, AddOnBatchRequest, EmbEditRequest, EmbMoveRequest, MoveBackRequest, StatusUpdateRequest
from constants import TAILORING_PREV, EMB_PREV, tailoring_status_values, embroidery_status_values

router = APIRouter()

def _addon_update_fields(item: dict, addons: list) -> tuple:
    """Compute the $set fields for an item's add-ons. Returns (fields, desc, total)."""
    addon_names = [f"{addon.get('name', '')}({addon.get('price') or 0})" for addon in addons]
    new_total = sum(float(addon.get('price') or 0) for addon in addons) if addons else 0.0
    new_desc = ", ".join(addon_names) if addon_names else "N/A"

    existing_received = float(item.get("addon_received") or 0)
    new_pending = 0.0 if not addons else round(new_total - existing_received, 2)
    new_mode = "N/A" if not addons else item.get("addon_pay_mode", "Pending")
    if addons:
        already_settled = str(new_mode).startswith("Settled")
        if existing_received > 0 and not already_settled:
            new_mode = f"Settled - {new_mode.split(' - ', 1)[1]}" if " - " in str(new_mode) else "Settled"
        elif existing_received <= 0 and not already_settled:
            new_mode = "Pending"

    update_fields = {
        "addon_desc": new_desc,
        "addon_amount": new_total,
        "addon_pay_mode": new_mode,
        "addon_pending": new_pending,
    }
    if not addons:
        update_fields["addon_received"] = 0
        update_fields["addon_pay_date"] = ""
    return update_fields, new_desc, new_total


@router.post("/addons")
async def add_addons(req: AddOnRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    item = await db.items.find_one({"id": req.item_id}, {"_id": 0})
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")
    if item.get("cancelled"):
        raise HTTPException(status_code=400, detail="Cannot modify a cancelled item")

    update_fields, new_desc, new_total = _addon_update_fields(item, req.addons)

    await db.items.update_one({"id": req.item_id}, {"$set": update_fields})
    await audit_log(db, "add_addons", current_user, "item", req.item_id, {"addon_amount": new_total})
    return {"message": "Add-ons saved", "addon_desc": new_desc, "addon_amount": new_total}


@router.post("/addons/batch")
async def add_addons_batch(req: AddOnBatchRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    """Save add-ons for many items in one request (used by the order add-on modal)."""
    ids = [entry.item_id for entry in req.items]
    items = await db.items.find({"id": {"$in": ids}}, {"_id": 0}).to_list(len(ids) + 1)
    by_id = {item["id"]: item for item in items if item.get("id")}

    missing = [i for i in ids if i not in by_id]
    if missing:
        raise HTTPException(status_code=404, detail=f"Items not found: {missing[:5]}")
    cancelled = [i for i in ids if by_id[i].get("cancelled")]
    if cancelled:
        raise HTTPException(status_code=400, detail=f"Cannot modify cancelled items: {cancelled[:5]}")

    ops = []
    for entry in req.items:
        update_fields, _, _ = _addon_update_fields(by_id[entry.item_id], entry.addons)
        ops.append(UpdateOne({"id": entry.item_id}, {"$set": update_fields}))
    await db.items.bulk_write(ops)
    await audit_log(db, "add_addons_batch", current_user, "items", "", {"item_count": len(ops)})
    return {"message": "Add-ons saved", "count": len(ops)}

# ==========================================
# JOB WORK (Status Updates)
# ==========================================

@router.get("/jobwork")
async def get_jobwork(
    db: AsyncIOMotorDatabase = Depends(get_db),
    tab: str = "tailoring",
    order_no: Optional[str] = None,
    date_filter: Optional[str] = None,
    delivery_filter: Optional[str] = None,
    current_user: dict = Depends(get_current_user_dep),
):
    query = {"cancelled": {"$ne": True}}

    if tab == "tailoring":
        query["tailoring_status"] = {"$in": tailoring_status_values(["Pending", "Stitched", "Delivered"])}
    else:
        query["embroidery_status"] = {"$in": embroidery_status_values(["Required", "In Progress", "Finished"])}

    if order_no and order_no != "All":
        query["order_no"] = order_no
    if date_filter and date_filter != "All":
        query["date"] = date_filter
    if delivery_filter and delivery_filter != "All":
        query["delivery_date"] = delivery_filter

    sort_stage = {"$sort": {"date": -1}}
    proj_stage = {"$project": {"_id": 0}}

    if tab == "tailoring":
        status_field = "tailoring_status"
        buckets = ["Pending", "Stitched", "Delivered"]
    else:
        status_field = "embroidery_status"
        buckets = ["Required", "In Progress", "Finished"]

    pipeline = [
        {"$match": query},
        {"$facet": {
            bucket: [
                {"$match": {status_field: {"$in": tailoring_status_values(bucket) if tab == "tailoring" else embroidery_status_values(bucket)}}},
                sort_stage,
                {"$limit": 500},
                proj_stage,
            ]
            for bucket in buckets
        }},
    ]
    results = await db.items.aggregate(pipeline).to_list(1)
    r = results[0] if results else {}
    for bucket in buckets:
        warn_if_capped(r.get(bucket, []), 500, f"GET /jobwork bucket {bucket}")

    if tab == "tailoring":
        return {
            "pending":   r.get("Pending", []),
            "stitched":  r.get("Stitched", []),
            "delivered": r.get("Delivered", []),
        }
    else:
        return {
            "required":    r.get("Required", []),
            "in_progress": r.get("In Progress", []),
            "finished":    r.get("Finished", []),
        }

# Legal forward transitions for /jobwork/move — reverse moves must go through
# /jobwork/move-back so status history stays consistent. Stored values may be
# legacy strings, so current status is canonicalized via *_status_values().
_MOVE_ALLOWED = {
    "tailoring": ({"Pending": {"Stitched"}, "Stitched": {"Delivered"}},
                  lambda v: next((b for b in ("Pending", "Stitched", "Delivered") if v in tailoring_status_values(b)), v)),
    "embroidery": ({"Required": {"In Progress"}, "In Progress": {"Finished"}},
                   lambda v: next((b for b in ("Required", "In Progress", "Finished") if v in embroidery_status_values(b)), v)),
}
_TAILORING_TARGETS = {"Pending", "Stitched", "Delivered"}
_EMB_TARGETS = {"Required", "In Progress", "Finished"}

@router.post("/jobwork/move")
async def move_jobwork(req: StatusUpdateRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    if req.new_status in _TAILORING_TARGETS:
        kind, field = "tailoring", "tailoring_status"
    elif req.new_status in _EMB_TARGETS:
        kind, field = "embroidery", "embroidery_status"
    else:
        return {"message": "0 items moved", "skipped": len(req.item_ids)}

    allowed, canon = _MOVE_ALLOWED[kind]
    docs = await db.items.find(
        {"id": {"$in": req.item_ids}}, {"_id": 0, "id": 1, field: 1}
    ).to_list(len(req.item_ids))
    legal_ids = [
        d["id"] for d in docs
        if req.new_status in allowed.get(canon(d.get(field) or ""), set())
    ]
    skipped = len(req.item_ids) - len(legal_ids)
    if not legal_ids:
        return {"message": "0 items moved", "skipped": skipped}

    update_fields = {field: req.new_status}
    if kind == "embroidery" and req.karigar:
        update_fields["karigar"] = req.karigar
    bulk_ops = [UpdateOne({"id": item_id}, {"$set": update_fields}) for item_id in legal_ids]
    result = await db.items.bulk_write(bulk_ops, ordered=False)
    await audit_log(db, "move", current_user, "jobwork", f"count:{len(legal_ids)}", {"status": req.new_status, "count": len(legal_ids), "skipped": skipped})
    msg = f"{result.modified_count} items moved to {req.new_status}"
    if skipped:
        msg += f" ({skipped} skipped — invalid transition)"
    return {"message": msg, "moved": result.modified_count, "skipped": skipped}

@router.post("/jobwork/move-back")
async def move_jobwork_back(req: MoveBackRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    if req.current_status in TAILORING_PREV:
        update_fields = {"tailoring_status": TAILORING_PREV[req.current_status]}
    elif req.current_status in EMB_PREV:
        update_fields = {"embroidery_status": EMB_PREV[req.current_status]}
    else:
        return {"message": "0 items moved back"}
    bulk_ops = [UpdateOne({"id": item_id}, {"$set": update_fields}) for item_id in req.item_ids]
    result = await db.items.bulk_write(bulk_ops, ordered=False)
    await audit_log(db, "move_back", current_user, "jobwork", f"count:{len(req.item_ids)}", {"from_status": req.current_status, "count": len(req.item_ids)})
    return {"message": f"{result.modified_count} items moved back"}

@router.post("/jobwork/move-emb")
async def move_embroidery(req: EmbMoveRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    needs_amounts = req.emb_customer_amount is not None and req.emb_customer_amount != 0
    if needs_amounts:
        # Batch-fetch all items once instead of one find_one per item
        existing_items = await db.items.find(
            {"id": {"$in": req.item_ids}}, {"_id": 0, "id": 1, "embroidery_received": 1, "embroidery_pay_mode": 1}
        ).to_list(len(req.item_ids))
        item_map = {i["id"]: i for i in existing_items}
    bulk_ops = []
    for item_id in req.item_ids:
        update_fields = {"embroidery_status": req.new_status}
        if req.emb_labour_amount is not None and req.emb_labour_amount > 0:
            update_fields["emb_labour_amount"] = req.emb_labour_amount
        if needs_amounts:
            existing = item_map.get(item_id, {})
            existing_emb_received = float(existing.get("embroidery_received") or 0)
            existing_emb_mode = existing.get("embroidery_pay_mode", "Pending")
            emb_pending = round(req.emb_customer_amount - existing_emb_received, 2)
            emb_mode = existing_emb_mode if str(existing_emb_mode).startswith("Settled") else ("Pending" if existing_emb_received <= 0 else existing_emb_mode)
            update_fields["embroidery_amount"] = req.emb_customer_amount
            update_fields["embroidery_pending"] = emb_pending
            update_fields["embroidery_pay_mode"] = emb_mode
        bulk_ops.append(UpdateOne({"id": item_id}, {"$set": update_fields}))
    result = await db.items.bulk_write(bulk_ops, ordered=False)
    await audit_log(db, "update_embroidery", current_user, "jobwork", f"count:{len(req.item_ids)}", {"new_status": req.new_status, "count": len(req.item_ids)})
    return {"message": f"{result.modified_count} embroidery items updated"}

@router.post("/jobwork/edit-emb")
async def edit_embroidery(req: EmbEditRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    update_fields = {}
    if req.karigar is not None:
        update_fields["karigar"] = req.karigar
    if req.emb_labour_amount is not None:
        update_fields["emb_labour_amount"] = req.emb_labour_amount
    if req.emb_customer_amount is not None:
        existing_edit_item = await db.items.find_one({"id": req.item_id}, {"_id": 0})
        existing_edit_received = float((existing_edit_item or {}).get("embroidery_received") or 0)
        existing_edit_mode = (existing_edit_item or {}).get("embroidery_pay_mode", "Pending")
        edit_pending = round(req.emb_customer_amount - existing_edit_received, 2)
        edit_mode = existing_edit_mode if str(existing_edit_mode).startswith("Settled") else ("Pending" if existing_edit_received <= 0 else existing_edit_mode)
        update_fields["embroidery_amount"] = req.emb_customer_amount
        update_fields["embroidery_pending"] = edit_pending
        update_fields["embroidery_pay_mode"] = edit_mode
    if not update_fields:
        return {"message": "Nothing to update"}
    result = await db.items.update_one({"id": req.item_id}, {"$set": update_fields})
    await audit_log(db, "edit_embroidery", current_user, "item", req.item_id, {"fields": list(update_fields.keys())})
    return {"message": "Updated" if result.modified_count > 0 else "No change"}

@router.get("/jobwork/filters")
async def get_jobwork_filters(db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    _nc = {"cancelled": {"$ne": True}}
    order_nos, dates, delivery_dates = await asyncio.gather(
        db.items.distinct("order_no", {**_nc, "order_no": {"$ne": "N/A"}}),
        db.items.distinct("date", _nc),
        db.items.distinct("delivery_date", {**_nc, "delivery_date": {"$ne": "N/A"}}),
    )
    return {
        "order_nos": sorted([o for o in order_nos if o]),
        "dates": sorted([d for d in dates if d], reverse=True),
        "delivery_dates": sorted([d for d in delivery_dates if d], reverse=True),
    }

# ==========================================
# SETTLEMENTS
# ==========================================
