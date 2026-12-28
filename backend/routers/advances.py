"""
Advances router.
"""
from fastapi import APIRouter, HTTPException, Query, Depends, Request
from typing import Optional, List, Dict, Any
from datetime import datetime, timezone, date
import uuid
import re
from bson import ObjectId
from motor.motor_asyncio import AsyncIOMotorDatabase
from .deps import get_db, get_current_user_dep, warn_if_capped
from data_quality import round_money, determine_payment_status, build_payment_mode_label
import auth as auth_module
from auth import audit_log
from .models import AdvanceCreateRequest, AdvanceUpdateRequest

router = APIRouter()

@router.get("/advances")
async def get_advances(
    db: AsyncIOMotorDatabase = Depends(get_db),
    name: Optional[str] = None,
    ref: Optional[str] = None,
    refs: Optional[str] = None,
    current_user: dict = Depends(get_current_user_dep),
):
    query = {}
    if name:
        query["name"] = name
    if ref:
        query["ref"] = ref
    elif refs:
        ref_list = [r.strip() for r in refs.split(",") if r.strip()]
        if ref_list:
            query["ref"] = {"$in": ref_list}
    advances = warn_if_capped(await db.advances.find(query, {"_id": 0}).sort("date", -1).to_list(2000), 2000, "GET /advances")
    return advances

@router.post("/advances")
async def create_advance(req: AdvanceCreateRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    adv = {"id": str(uuid.uuid4()), "ref": req.ref, "name": req.name, "amount": req.amount, "date": req.date, "mode": req.mode or "Cash", "tally": False, "created_at": datetime.now(timezone.utc).isoformat()}
    await db.advances.insert_one(adv)
    await audit_log(db, "create", current_user, "advance", adv["id"], {"ref": req.ref, "amount": req.amount})
    adv.pop("_id", None)
    return adv

@router.put("/advances/{advance_id}")
async def update_advance(advance_id: str, req: AdvanceUpdateRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    update = {k: v for k, v in req.model_dump().items() if v is not None}  # None = not provided; False/0 are valid values
    if not update:
        return {"message": "Nothing to update"}
    result = await db.advances.update_one({"id": advance_id}, {"$set": update})
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="Advance not found")
    await audit_log(db, "update", current_user, "advance", advance_id, {"fields": list(update.keys())})
    return {"message": "Advance updated"}

@router.delete("/advances/{advance_id}")
async def delete_advance(advance_id: str, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    adv = await db.advances.find_one({"id": advance_id}, {"_id": 0, "amount": 1, "ref": 1, "mode": 1})
    if not adv:
        raise HTTPException(status_code=404, detail="Advance not found")
    if (adv.get("amount") or 0) > 0 and adv.get("mode") != "Adjusted" and adv.get("ref"):
        # Block only if deleting THIS advance would leave settlement
        # adjustments (negative "Adjusted" entries) exceeding the remaining
        # positive advances for the ref — not merely because some other
        # advance on the same ref was consumed.
        agg = await db.advances.aggregate([
            {"$match": {"ref": adv["ref"]}},
            {"$group": {"_id": None,
                "pos": {"$sum": {"$cond": [
                    {"$and": [{"$gt": ["$amount", 0]}, {"$ne": ["$mode", "Adjusted"]}]},
                    "$amount", 0]}},
                "adj": {"$sum": {"$cond": [
                    {"$and": [{"$lt": ["$amount", 0]}, {"$eq": ["$mode", "Adjusted"]}]},
                    {"$multiply": ["$amount", -1]}, 0]}},
            }},
        ]).to_list(1)
        row = agg[0] if agg else {}
        pos_total = row.get("pos") or 0
        adj_total = row.get("adj") or 0
        remaining = pos_total - (adv.get("amount") or 0)
        if remaining < adj_total - 0.01:
            raise HTTPException(
                status_code=400,
                detail=f"Cannot delete: ₹{adj_total - remaining:.2f} of settlement adjustments "
                       f"would exceed the remaining advance balance for this ref. "
                       f"Delete the settlement adjustment(s) first."
            )
    result = await db.advances.delete_one({"id": advance_id})
    if result.deleted_count == 0:
        raise HTTPException(status_code=404, detail="Advance not found")
    await audit_log(db, "delete", current_user, "advance", advance_id, {})
    return {"message": "Advance deleted"}

