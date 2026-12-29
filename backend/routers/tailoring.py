"""
Tailoring router.
"""
import asyncio
from fastapi import APIRouter, HTTPException, Query, Depends, Request
from typing import Optional, List, Dict, Any
from datetime import datetime, timezone, date
import uuid
import re
from bson import ObjectId
from pymongo import UpdateOne
from motor.motor_asyncio import AsyncIOMotorDatabase
from .deps import get_db, get_current_user_dep, warn_if_capped
from data_quality import round_money, determine_payment_status, build_payment_mode_label
import auth as auth_module
from auth import audit_log
from .models import AddOnRequest, TAILORING_RATES, TailoringOrderRequest, SplitItem, SplitTailoringRequest, merge_settings
from constants import TAILORING_STATUS, EMBROIDERY_STATUS, tailoring_status_values, embroidery_status_values

router = APIRouter()

@router.get("/tailoring/awaiting")
async def get_awaiting_orders(db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    pipeline = [
        {"$match": {"tailoring_status": {"$in": tailoring_status_values("Awaiting Order")}, "cancelled": {"$ne": True}}},
        {"$group": {
            "_id": {"name": "$name", "ref": "$ref"},
            "items": {"$push": {
                "id": "$id", "barcode": "$barcode", "price": "$price",
                "qty": "$qty", "article_type": "$article_type",
                "embroidery_status": "$embroidery_status"
            }},
            "date": {"$first": "$date"},
            "count": {"$sum": 1}
        }},
        {"$sort": {"date": -1}}
    ]
    result = warn_if_capped(await db.items.aggregate(pipeline).to_list(200), 200, "GET /tailoring/groups")
    return [{"name": r["_id"]["name"], "ref": r["_id"]["ref"], "date": r["date"],
             "items": r["items"], "count": r["count"]} for r in result]

@router.post("/tailoring/assign")
async def assign_tailoring(req: TailoringOrderRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    item_ids = [a.get("item_id") for a in req.assignments]
    stored_settings, existing_items_list = await asyncio.gather(
        db.settings.find_one({"key": "app_settings"}, {"_id": 0}),
        db.items.find(
            {"id": {"$in": item_ids}},
            {"_id": 0, "id": 1, "order_no": 1, "embroidery_status": 1,
             "tailoring_received": 1, "tailoring_pay_mode": 1}
        ).to_list(len(item_ids)),
    )
    settings = merge_settings(stored_settings)
    tailoring_rates = settings.get("tailoring_rates", {})
    item_map = {i["id"]: i for i in existing_items_list}

    bulk_ops = []
    reassigned = []   # items moved off a different existing order_no
    emb_reset = []    # items whose embroidery status is being overwritten
    for assignment in req.assignments:
        item_id = assignment.get("item_id")
        article_type = assignment.get("article_type", "Shirt")
        emb_status = assignment.get("embroidery_status", "Not Required")

        prev_order = (item_map.get(item_id) or {}).get("order_no") or "N/A"
        if prev_order != "N/A" and prev_order != req.order_no:
            reassigned.append({"item_id": item_id, "from": prev_order})
        prev_emb = (item_map.get(item_id) or {}).get("embroidery_status") or "N/A"
        if prev_emb not in embroidery_status_values(["N/A", "Not Required"]) and prev_emb != emb_status:
            emb_reset.append({"item_id": item_id, "from": prev_emb})

        rate_data = tailoring_rates.get(article_type, {})
        if isinstance(rate_data, dict):
            tail_amt = rate_data.get("tailoring", 0)
            labour_amt = rate_data.get("labour", 0)
        else:
            tail_amt, labour_amt = TAILORING_RATES.get(article_type, (0, 0))

        existing_item = item_map.get(item_id, {})
        existing_tail_received = float(existing_item.get("tailoring_received") or 0)
        existing_tail_mode = existing_item.get("tailoring_pay_mode", "Pending")
        tail_pending = round(tail_amt - existing_tail_received, 2)
        tail_mode = existing_tail_mode if str(existing_tail_mode).startswith("Settled") else ("Pending" if existing_tail_received <= 0 else existing_tail_mode)

        fields = {
            "tailoring_status": TAILORING_STATUS["Pending"],
            "article_type": article_type,
            "order_no": req.order_no,
            "delivery_date": req.delivery_date,
            "tailoring_amount": tail_amt,
            "tailoring_pending": tail_pending,
            "tailoring_pay_mode": tail_mode,
            "labour_amount": labour_amt,
            "embroidery_status": emb_status,
        }
        if emb_status == EMBROIDERY_STATUS["Required"]:
            fields["embroidery_pay_mode"] = "Pending"
        bulk_ops.append(UpdateOne({"id": item_id}, {"$set": fields}))

    if not bulk_ops:
        return {"message": "0 items assigned"}
    result = await db.items.bulk_write(bulk_ops, ordered=False)
    await audit_log(db, "assign_tailoring", current_user, "order", req.order_no, {"count": len(req.assignments), "modified_count": result.modified_count, "reassigned": len(reassigned), "emb_reset": len(emb_reset)})
    resp = {"message": f"{result.modified_count} items assigned to order {req.order_no}"}
    if reassigned:
        resp["reassigned"] = reassigned
    if emb_reset:
        resp["embroidery_reset"] = emb_reset
    return resp

@router.post("/tailoring/split")
async def split_and_assign(req: SplitTailoringRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    item = await db.items.find_one({"id": req.item_id}, {"_id": 0})
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")
    if item.get("cancelled"):
        raise HTTPException(status_code=400, detail="Cannot split a cancelled item")
    existing_order = item.get("order_no")
    if existing_order and existing_order != "N/A":
        raise HTTPException(
            status_code=400,
            detail="Item is already assigned to an order — unassign it before splitting",
        )

    # Fetch tailoring rates from settings instead of hardcoded values
    stored_settings = await db.settings.find_one({"key": "app_settings"}, {"_id": 0})
    settings = merge_settings(stored_settings)
    tailoring_rates = settings.get("tailoring_rates", {})

    original_qty = item.get("qty") or 0
    original_fabric_amount = float(item.get("fabric_amount") or 0)
    original_fabric_received = float(item.get("fabric_received") or 0)
    original_tail_received = float(item.get("tailoring_received") or 0)

    orig_fabric_mode = str(item.get("fabric_pay_mode", "Pending"))
    orig_tail_mode = str(item.get("tailoring_pay_mode", "Pending"))
    orig_fabric_date = item.get("fabric_pay_date", "N/A")
    orig_tail_date = item.get("tailoring_pay_date", "N/A")

    # Split quantities must account for the full original qty — the frontend
    # enforces this, but guard the API too so direct calls can't corrupt totals.
    split_qty_total = sum(s.qty or 0 for s in req.splits)
    if abs(split_qty_total - original_qty) > 0.01:
        raise HTTPException(
            status_code=400,
            detail=f"Split quantities ({split_qty_total}) must equal original qty ({original_qty})"
        )

    n_splits = len(req.splits)
    split_qtys = [s.qty or 0 for s in req.splits]
    qty_total = sum(split_qtys) or 1

    def _shares(total):
        """Divide `total` proportionally to split qty; pieces sum exactly to total."""
        out, run = [], 0.0
        for i, q in enumerate(split_qtys):
            if i == n_splits - 1:
                out.append(round_money(total - run))
            else:
                share = round_money(total * q / qty_total)
                out.append(share)
                run = round_money(run + share)
        return out

    fabric_amts   = _shares(original_fabric_amount)
    fab_received  = _shares(original_fabric_received)
    tail_received = _shares(original_tail_received)

    def _mode_suffix(mode):
        m = str(mode or "")
        if m.startswith("Settled - "):
            return [p.strip() for p in m.split("Settled - ", 1)[1].split(",") if p.strip()]
        return []

    fab_modes = _mode_suffix(orig_fabric_mode)
    tail_modes = _mode_suffix(orig_tail_mode)

    def _cat_fields(amount, received, modes, orig_date):
        pending = round_money(amount - received)
        return {
            "received": received,
            "pending": pending,
            "mode": build_payment_mode_label(modes, pending, received),
            "date": orig_date if received != 0 else "N/A",
        }

    # Per-piece tailoring rate lookups
    piece_rates = []
    for split in req.splits:
        rate_data = tailoring_rates.get(split.article_type, {})
        if isinstance(rate_data, dict):
            piece_rates.append((rate_data.get("tailoring", 0), rate_data.get("labour", 0)))
        else:
            piece_rates.append(TAILORING_RATES.get(split.article_type, (0, 0)))

    first_update = None
    new_docs = []
    for idx, split in enumerate(req.splits):
        tail_amt, labour_amt = piece_rates[idx]

        fab = _cat_fields(fabric_amts[idx], fab_received[idx], fab_modes, orig_fabric_date)
        tail = _cat_fields(tail_amt, tail_received[idx], tail_modes, orig_tail_date)

        if idx == 0:
            # Original piece keeps add-on, embroidery money, labour-payment and
            # tally state untouched — only its share of fabric/tailoring changes.
            first_update = {
                "qty": split.qty,
                "fabric_amount": fabric_amts[0],
                "fabric_received": fab["received"],
                "fabric_pending": fab["pending"],
                "fabric_pay_mode": fab["mode"],
                "fabric_pay_date": fab["date"],
                "article_type": split.article_type,
                "tailoring_status": TAILORING_STATUS["Awaiting Order"],
                "tailoring_amount": tail_amt,
                "tailoring_received": tail["received"],
                "tailoring_pending": tail["pending"],
                "tailoring_pay_mode": tail["mode"],
                "tailoring_pay_date": tail["date"],
                "labour_amount": labour_amt,
                "embroidery_status": split.embroidery_status,
            }
            if split.embroidery_status == EMBROIDERY_STATUS["Required"] and not str(item.get("embroidery_pay_mode", "")).startswith("Settled"):
                first_update["embroidery_pay_mode"] = "Pending"
        else:
            new_item = {**item}
            new_item.pop("_id", None)
            new_item["id"] = str(uuid.uuid4())
            new_item["qty"] = split.qty
            new_item["fabric_amount"] = fabric_amts[idx]
            new_item["fabric_received"] = fab["received"]
            new_item["fabric_pending"] = fab["pending"]
            new_item["fabric_pay_mode"] = fab["mode"]
            new_item["fabric_pay_date"] = fab["date"]

            # Add-on and embroidery charges stay with the original piece only.
            new_item["addon_desc"] = "N/A"
            new_item["addon_amount"] = 0
            new_item["addon_received"] = 0
            new_item["addon_pending"] = 0
            new_item["addon_pay_mode"] = "N/A"
            new_item["addon_pay_date"] = "N/A"
            new_item["embroidery_amount"] = 0
            new_item["embroidery_received"] = 0
            new_item["embroidery_pending"] = 0
            new_item["embroidery_pay_mode"] = "Pending" if split.embroidery_status == EMBROIDERY_STATUS["Required"] else "N/A"
            new_item["embroidery_pay_date"] = "N/A"
            new_item["emb_labour_amount"] = 0
            new_item["emb_labour_paid"] = "N/A"
            new_item["emb_labour_date"] = "N/A"
            new_item["emb_labour_payment_mode"] = "N/A"
            new_item["emb_labour_payment_id"] = ""
            new_item["karigar"] = "N/A"

            # New pieces are unpaid, untallied work.
            new_item["labour_paid"] = "N/A"
            new_item["labour_pay_date"] = "N/A"
            new_item["labour_payment_mode"] = "N/A"
            new_item["labour_payment_id"] = ""
            new_item["tally_fabric"] = False
            new_item["tally_tailoring"] = False
            new_item["tally_embroidery"] = False
            new_item["tally_addon"] = False

            new_item["article_type"] = split.article_type
            new_item["tailoring_status"] = TAILORING_STATUS["Awaiting Order"]
            new_item["order_no"] = "N/A"
            new_item["delivery_date"] = "N/A"
            new_item["tailoring_amount"] = tail_amt
            new_item["tailoring_received"] = tail["received"]
            new_item["tailoring_pending"] = tail["pending"]
            new_item["tailoring_pay_mode"] = tail["mode"]
            new_item["tailoring_pay_date"] = tail["date"]
            new_item["labour_amount"] = labour_amt
            new_item["embroidery_status"] = split.embroidery_status
            new_item["created_at"] = datetime.now(timezone.utc).isoformat()
            new_docs.append(new_item)

    if first_update:
        # Atomic compare-and-swap on qty: a concurrent or repeated split call
        # that already rewrote this item fails here instead of silently
        # inserting a duplicate set of pieces (qty inflation + dup barcodes).
        res = await db.items.update_one(
            {"id": req.item_id, "qty": original_qty}, {"$set": first_update}
        )
        if res.matched_count == 0:
            raise HTTPException(
                status_code=409,
                detail="Item was modified by another operation — reload and try again",
            )
    try:
        if new_docs:
            await db.items.insert_many(new_docs)
    except Exception:
        # Piece-0 was already rewritten — restore its original fields so a
        # failed insert doesn't silently destroy quantity.
        if first_update:
            await db.items.update_one(
                {"id": req.item_id},
                {"$set": {k: item.get(k) for k in first_update}},
            )
        raise

    await audit_log(db, "split", current_user, "item", req.item_id, {"pieces": len(req.splits)})
    
    # Return all item IDs (original + new) so frontend can track them
    all_item_ids = [req.item_id] + [doc["id"] for doc in new_docs]
    return {
        "message": f"Item split into {len(req.splits)} pieces. Fill in order details to assign.",
        "item_ids": all_item_ids
    }

# ==========================================
# ADDONS
# ==========================================

