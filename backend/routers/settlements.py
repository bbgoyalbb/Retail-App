"""
Settlements router.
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
from .deps import get_db, get_current_user_dep
from data_quality import round_money, determine_payment_status, build_payment_mode_label
import auth as auth_module
from auth import audit_log
from .models import SettlementRequest, SettlementEditRequest, SettlementConvertRequest, SettlementDeleteRequest

router = APIRouter()


def _distribute_by_pending(pendings: List[float], total_to_pay: float) -> List[float]:
    """Distribute ``total_to_pay`` across items pro-rata by signed pending.

    ``pendings`` may mix positive (customer owes) and negative (goods-return
    credit) balances; shares carry the pending's sign so credits are consumed
    proportionally. Returned shares always sum exactly to ``total_to_pay``.

    Full settlement (``sum(pendings) == total_to_pay``) returns the pendings
    themselves so every balance zeroes exactly. The rounding residual of a
    partial/over payment lands on the largest absolute pending to minimise
    distortion.
    """
    pends = [round_money(p) for p in pendings]
    n = len(pends)
    if n == 0:
        return []

    total = round_money(sum(pends))
    target = round_money(total_to_pay)

    if total == target:
        # Full settlement — each share equals the item's pending, zeroing it.
        return list(pends)
    if total == 0:
        # Degenerate: non-zero pendings summing to zero with a non-zero
        # allotment — split evenly rather than dividing by zero.
        base = round_money(target / n)
        shares = [base] * n
        shares[-1] = round_money(target - base * (n - 1))
        return shares

    shares = []
    running = 0.0
    for p in pends:
        share = round_money((p / total) * target)
        shares.append(share)
        running = round_money(running + share)

    residual = round_money(target - running)
    if residual != 0:
        idx = max(range(n), key=lambda i: abs(pends[i]))
        shares[idx] = round_money(shares[idx] + residual)

    return shares


@router.get("/settlements/balances")
async def get_settlement_balances(db: AsyncIOMotorDatabase = Depends(get_db), name: Optional[str] = None, ref: Optional[str] = None, current_user: dict = Depends(get_current_user_dep)):
    if not ref:
        return {"fabric": 0, "tailoring": 0, "embroidery": 0, "addon": 0, "advance": 0}

    _ns = {"$not": {"$regex": "^Settled"}}
    _nc = {"$ne": True}
    facet_pipeline = [{"$match": {"ref": ref, "cancelled": _nc}}, {"$facet": {
        "fab":  [{"$match": {"fabric_amount":     {"$ne": 0}, "fabric_pay_mode":     _ns}}, {"$group": {"_id": None, "t": {"$sum": "$fabric_pending"}}}],
        "tail": [{"$match": {"tailoring_amount":  {"$ne": 0}, "tailoring_pay_mode":  _ns}}, {"$group": {"_id": None, "t": {"$sum": "$tailoring_pending"}}}],
        "emb":  [{"$match": {"embroidery_amount": {"$ne": 0}, "embroidery_pay_mode": _ns}}, {"$group": {"_id": None, "t": {"$sum": "$embroidery_pending"}}}],
        "addon":[{"$match": {"addon_amount":      {"$ne": 0}, "addon_pay_mode":      _ns}}, {"$group": {"_id": None, "t": {"$sum": "$addon_pending"}}}],
    }}]
    pipeline_adv = [{"$match": {"ref": ref}}, {"$group": {"_id": None, "total": {"$sum": "$amount"}}}]

    items_res, adv = await asyncio.gather(
        db.items.aggregate(facet_pipeline).to_list(1),
        db.advances.aggregate(pipeline_adv).to_list(1),
    )

    r = items_res[0] if items_res else {}
    return {
        "fabric":    r["fab"][0]["t"]  if r.get("fab")  else 0,
        "tailoring": r["tail"][0]["t"] if r.get("tail") else 0,
        "embroidery":r["emb"][0]["t"]  if r.get("emb")  else 0,
        "addon":     r["addon"][0]["t"] if r.get("addon") else 0,
        "advance":   adv[0]["total"]   if adv           else 0,
    }

@router.post("/settlements/pay")
async def process_settlement(req: SettlementRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    modes_str = ", ".join(req.payment_modes) if req.payment_modes else "Cash"
    total_allocated = round_money(
        req.allot_fabric + req.allot_tailoring + req.allot_embroidery + req.allot_addon + req.allot_advance
    )
    fresh_payment = round_money(req.fresh_payment)

    if total_allocated == 0:
        raise HTTPException(status_code=400, detail="Please allocate at least some amount")

    current_balances, all_items = await asyncio.gather(
        get_settlement_balances(db=db, ref=req.ref, current_user=current_user),
        db.items.find({"ref": req.ref, "cancelled": {"$ne": True}}, {"_id": 0}).to_list(500),
    )

    available_advance = round_money(current_balances["advance"])
    # Fix: Use the specific advance_amount provided by frontend without additional rounding
    # Frontend already handles distribution correctly, so use the exact amount
    advance_to_use = req.advance_amount if req.use_advance else 0.0

    if advance_to_use < 0:
        raise HTTPException(status_code=400, detail="Advance amount cannot be negative")

    if advance_to_use > available_advance + 0.01:
        raise HTTPException(status_code=400,
            detail=f"Advance shortfall: tried to use ₹{advance_to_use:.2f} but only ₹{available_advance:.2f} advance available for this order")

    # Advance can only fund the shortfall — the frontend sends each order's
    # FULL advance balance, which often exceeds what's needed. Clamp to the
    # unfunded portion so excess advance stays as credit instead of being
    # consumed into thin air.
    needed_from_advance = round_money(max(0.0, total_allocated - fresh_payment))
    if advance_to_use > needed_from_advance + 0.01:
        advance_to_use = needed_from_advance

    # Under-funding check: fresh payment + advance used must cover the
    # allotment. Overpayment via fresh_payment is still allowed (pending
    # goes negative as credit) — but advance can never fund the excess.
    funded = round_money(fresh_payment + advance_to_use)
    if funded < total_allocated - 0.01:
        raise HTTPException(status_code=400,
            detail=f"Allocation mismatch: allotted ₹{total_allocated:.2f} but only ₹{funded:.2f} funded "
                   f"(fresh ₹{fresh_payment:.2f} + advance ₹{advance_to_use:.2f})")

    # Fix: Remove payment shortfall check when use_advance is true
    # The frontend distributes fresh payment and advance proportionally, so some orders may get 0 fresh payment
    # but should still be settled using their allocated advance
    if not req.use_advance and total_allocated > 0 and fresh_payment < total_allocated - 0.01:
        raise HTTPException(status_code=400,
            detail=f"Payment shortfall: allocated ₹{total_allocated:.2f} but only ₹{fresh_payment:.2f} available")
    if not req.use_advance and total_allocated < 0 and fresh_payment > total_allocated + 0.01:
        raise HTTPException(status_code=400,
            detail=f"Payout shortfall: allocated ₹{total_allocated:.2f} but only ₹{fresh_payment:.2f} payout recorded")

    # Over-payment is allowed: excess is distributed pro-rata and pending goes negative.
    # Pool-match is validated on the frontend as a warning, not a hard block here.

    # Fetch items ONCE for all categories - prevents 4x database round trips
    shared_bulk_ops: list = []

    def collect_pro_rata(pay_mode_field, pay_date_field, received_field, pending_field, total_to_pay):
        def apply_share(item, share):
            existing_received = round_money(item.get(received_field, 0))
            new_received = round_money(existing_received + share)
            new_balance = round_money(round_money(item.get(pending_field, 0)) - share)
            update = {
                pay_date_field: req.payment_date,
                received_field: new_received,
                pending_field: new_balance,
                # Label by resulting state: any non-zero received counts as
                # Settled, pending-only stays Pending, zeroed becomes N/A —
                # a zero-share item must not be falsely marked Settled.
                pay_mode_field: build_payment_mode_label(req.payment_modes, new_balance, new_received),
            }
            shared_bulk_ops.append(UpdateOne({"id": item["id"]}, {"$set": update}))

        # Every unsettled item with a non-zero pending of EITHER sign is
        # eligible — return/credit articles carry negative pending and must
        # participate so a full settlement zeroes them exactly like positive
        # balances. Signed-pending weighting makes shares sum to the allotment
        # while preserving each item's sign (credit consumed proportionally).
        eligible = [i for i in all_items
                    if round_money(i.get(pending_field, 0)) != 0
                    and not str(i.get(pay_mode_field, "")).startswith("Settled")]
        if not eligible:
            return

        shares = _distribute_by_pending(
            [i.get(pending_field, 0) for i in eligible], total_to_pay
        )
        for item, share in zip(eligible, shares):
            apply_share(item, share)

    if req.allot_fabric != 0:
        collect_pro_rata("fabric_pay_mode", "fabric_pay_date", "fabric_received", "fabric_pending", req.allot_fabric)
    if req.allot_tailoring != 0:
        collect_pro_rata("tailoring_pay_mode", "tailoring_pay_date", "tailoring_received", "tailoring_pending", req.allot_tailoring)
    if req.allot_embroidery != 0:
        collect_pro_rata("embroidery_pay_mode", "embroidery_pay_date", "embroidery_received", "embroidery_pending", req.allot_embroidery)
    if req.allot_addon != 0:
        collect_pro_rata("addon_pay_mode", "addon_pay_date", "addon_received", "addon_pending", req.allot_addon)

    if shared_bulk_ops:
        await db.items.bulk_write(shared_bulk_ops, ordered=False)

    if req.allot_advance > 0:
        # A submission with only an advance allotment is a standalone advance
        # (not settlement-linked), so tag it differently — settlement delete
        # must not remove it.
        cats_zero = all(round_money(v) == 0 for v in (
            req.allot_fabric, req.allot_tailoring, req.allot_embroidery, req.allot_addon
        ))
        adv = {
            "id": str(uuid.uuid4()),
            "date": req.payment_date,
            "name": req.customer_name,
            "ref": req.ref,
            "amount": req.allot_advance,
            "mode": modes_str,
            "tally": False,
            "source": "advance" if cats_zero else "settlement",
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        await db.advances.insert_one(adv)

    if advance_to_use > 0:
        adjustment = {
            "id": str(uuid.uuid4()),
            "date": req.payment_date,
            "name": req.customer_name,
            "ref": req.ref,
            "amount": -advance_to_use,
            "mode": "Adjusted",
            "tally": False,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        await db.advances.insert_one(adjustment)

    await audit_log(db, "settlement", current_user, "bill", req.ref, {
        "allot_fabric": req.allot_fabric,
        "allot_tailoring": req.allot_tailoring,
        "allot_embroidery": req.allot_embroidery,
        "allot_addon": req.allot_addon,
        "allot_advance": req.allot_advance,
        "fresh_payment": req.fresh_payment,
        "use_advance": req.use_advance,
    })

    return {"message": "Settlement processed successfully"}

# ==========================================
# SETTLEMENT DETAILS / EDIT
# ==========================================

_SETTLE_CATS = [
    ("fabric",     "fabric_amount",     "fabric_received",     "fabric_pending",     "fabric_pay_mode",     "fabric_pay_date"),
    ("tailoring",  "tailoring_amount",  "tailoring_received",  "tailoring_pending",  "tailoring_pay_mode",  "tailoring_pay_date"),
    ("embroidery", "embroidery_amount", "embroidery_received", "embroidery_pending", "embroidery_pay_mode", "embroidery_pay_date"),
    ("addon",      "addon_amount",      "addon_received",      "addon_pending",      "addon_pay_mode",      "addon_pay_date"),
]

def _settled_items_for_cat(items, cat):
    _, amt_f, _, pend_f, mode_f, _ = cat
    return [i for i in items
            if str(i.get(mode_f, "")).startswith("Settled")
            and (round_money(i.get(amt_f, 0)) != 0 or round_money(i.get(pend_f, 0)) != 0)]

def _mode_counter(items, mode_f):
    counts = {}
    for i in items:
        m = str(i.get(mode_f, "") or "")
        if m:
            counts[m] = counts.get(m, 0) + 1
    return max(counts.items(), key=lambda kv: kv[1])[0] if counts else ""

def _date_counter(items, date_f):
    counts = {}
    for i in items:
        d = i.get(date_f, "")
        if d:
            counts[d] = counts.get(d, 0) + 1
    return max(counts.items(), key=lambda kv: kv[1])[0] if counts else ""

def _advance_split(advances, old_dates):
    """Return (advance_consumed, new_advance_collected) for a settled order."""
    consumed = 0.0
    new_adv = 0.0
    for a in advances:
        amt = round_money(a.get("amount", 0))
        mode = a.get("mode", "")
        if amt < 0 and mode == "Adjusted":
            consumed += -amt
        elif amt > 0 and mode != "Adjusted" and not a.get("tally") and a.get("date") in old_dates:
            new_adv += amt
    return round_money(consumed), round_money(new_adv)

@router.get("/settlements/details")
async def get_settlement_details(ref: str = Query(...), db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    items, advances = await asyncio.gather(
        db.items.find({"ref": ref, "cancelled": {"$ne": True}}, {"_id": 0}).to_list(500),
        db.advances.find({"ref": ref}, {"_id": 0}).to_list(500),
    )

    categories = {}
    old_dates = set()
    total_received = 0.0
    for cat in _SETTLE_CATS:
        key, amt_f, rec_f, pend_f, mode_f, date_f = cat
        eligible = _settled_items_for_cat(items, cat)
        if not eligible:
            continue
        categories[key] = {
            "received": round_money(sum(round_money(i.get(rec_f, 0)) for i in eligible)),
            "amount":   round_money(sum(round_money(i.get(amt_f, 0)) for i in eligible)),
            "pending":  round_money(sum(round_money(i.get(pend_f, 0)) for i in eligible)),
            "pay_date": _date_counter(eligible, date_f),
            "pay_mode": _mode_counter(eligible, mode_f),
        }
        total_received = round_money(total_received + categories[key]["received"])
        if categories[key]["pay_date"]:
            old_dates.add(categories[key]["pay_date"])

    consumed, new_adv = _advance_split(advances, old_dates)
    # fresh payment = total received in categories - advance consumed + new advance collected
    amount_received = round_money(total_received - consumed + new_adv)

    return {
        "ref": ref,
        "is_settled": len(categories) > 0,
        "categories": categories,
        "amount_received": amount_received,
        "advance_used": consumed,
        "new_advance": new_adv,
        "advances": advances,
    }

@router.post("/settlements/edit")
async def edit_settlement(req: SettlementEditRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    modes_list = [m.strip() for m in req.payment_modes if m and m.strip()]
    modes_str = ", ".join(modes_list) if modes_list else "Cash"
    if req.amount_received < 0:
        raise HTTPException(status_code=400, detail="Amount received cannot be negative")

    items, advances = await asyncio.gather(
        db.items.find({"ref": req.ref, "cancelled": {"$ne": True}}, {"_id": 0}).to_list(500),
        db.advances.find({"ref": req.ref}, {"_id": 0}).to_list(500),
    )

    # Collect settled categories and their eligible items
    cat_data = {}
    old_dates = set()
    for cat in _SETTLE_CATS:
        eligible = _settled_items_for_cat(items, cat)
        if eligible:
            cat_data[cat[0]] = eligible
            d = _date_counter(eligible, cat[5])
            if d:
                old_dates.add(d)

    if not cat_data:
        raise HTTPException(status_code=400, detail="No settled categories found for this order")

    consumed, new_adv = _advance_split(advances, old_dates)

    # Target total to distribute across settled categories:
    # fresh payment covers (categories total - advance applied + new advance collected)
    target_total = max(0.0, round_money(req.amount_received - new_adv + consumed))

    # Distribute target across categories pro-rata by category amount
    cat_keys = list(cat_data.keys())
    cat_totals = {}
    for cat in _SETTLE_CATS:
        key, amt_f, rec_f, _, _, _ = cat
        if key not in cat_data:
            continue
        eligible = cat_data[key]
        cat_totals[key] = {
            "old_received": round_money(sum(round_money(i.get(rec_f, 0)) for i in eligible)),
            "weight": round_money(sum(round_money(i.get(amt_f, 0)) for i in eligible)),
        }

    grand_weight = sum(v["weight"] for v in cat_totals.values())
    if grand_weight <= 0:
        # Fallback: weight by old received totals
        grand_weight = sum(v["old_received"] for v in cat_totals.values())
        for v in cat_totals.values():
            v["weight"] = v["old_received"]
    if grand_weight <= 0:
        grand_weight = len(cat_totals)
        for v in cat_totals.values():
            v["weight"] = 1

    cat_alloc = {}
    running = 0.0
    for idx, key in enumerate(cat_keys):
        if idx == len(cat_keys) - 1:
            cat_alloc[key] = round_money(target_total - running)
        else:
            share = round_money((cat_totals[key]["weight"] / grand_weight) * target_total)
            cat_alloc[key] = share
            running = round_money(running + share)

    # Apply per-item updates
    bulk_ops = []
    for cat in _SETTLE_CATS:
        key, amt_f, rec_f, pend_f, mode_f, date_f = cat
        if key not in cat_data:
            continue
        eligible = cat_data[key]
        delta = round_money(cat_alloc[key] - cat_totals[key]["old_received"])
        if abs(delta) < 0.005 and req.payment_date == _date_counter(eligible, date_f) and _mode_counter(eligible, mode_f) == f"Settled - {modes_str}":
            continue

        # Weight by absolute amount — settled categories can now contain
        # negative-amount items (returns), which would otherwise zero out
        # or invert the pro-rata distribution.
        total_weight = sum(abs(round_money(i.get(amt_f, 0))) for i in eligible)
        running_item = 0.0
        for idx, item in enumerate(eligible):
            weight = abs(round_money(item.get(amt_f, 0)))
            if idx == len(eligible) - 1:
                share = round_money(delta - running_item)
            elif total_weight > 0:
                share = round_money((weight / total_weight) * delta)
                running_item = round_money(running_item + share)
            else:
                share = 0

            new_received = round_money(round_money(item.get(rec_f, 0)) + share)
            new_pending = round_money(round_money(item.get(pend_f, 0)) - share)
            update = {
                date_f: req.payment_date,
                rec_f: new_received,
                pend_f: new_pending,
                mode_f: build_payment_mode_label(modes_list, new_pending, new_received),
            }
            bulk_ops.append(UpdateOne({"id": item["id"]}, {"$set": update}))

    if bulk_ops:
        await db.items.bulk_write(bulk_ops, ordered=False)

    # Move settlement-created advance entries to the new date/mode
    adv_ops = []
    for adv in advances:
        amt = round_money(adv.get("amount", 0))
        mode = adv.get("mode", "")
        is_adjustment = amt < 0 and mode == "Adjusted"
        is_settle_adv = amt > 0 and mode != "Adjusted" and not adv.get("tally") and adv.get("date") in old_dates
        if not (is_adjustment or is_settle_adv):
            continue
        upd = {"date": req.payment_date}
        if is_settle_adv:
            upd["mode"] = modes_str
        adv_ops.append(UpdateOne({"id": adv["id"]}, {"$set": upd}))
    if adv_ops:
        await db.advances.bulk_write(adv_ops, ordered=False)

    await audit_log(db, "settlement_edit", current_user, "bill", req.ref, {
        "payment_date": req.payment_date,
        "payment_modes": modes_list,
        "amount_received": req.amount_received,
        "categories_updated": list(cat_data.keys()),
    })

    return {"message": "Settlement updated successfully"}


def _collect_settled_cats(items):
    """Return ({cat_key: [items]}, {pay_dates}) for categories in Settled state."""
    cat_data = {}
    old_dates = set()
    for cat in _SETTLE_CATS:
        eligible = _settled_items_for_cat(items, cat)
        if eligible:
            cat_data[cat[0]] = eligible
            d = _date_counter(eligible, cat[5])
            if d:
                old_dates.add(d)
    return cat_data, old_dates


@router.post("/settlements/convert-advance")
async def convert_settlement_to_advance(req: SettlementConvertRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    """Move part/all of a settled order's received money back into advance credit.

    Reverses the settlement receipt pro-rata across settled categories and
    items: received decreases, pending increases (pending + received = amount
    is preserved), and items whose received reaches zero flip back to
    Pending/N/A. An advances doc is created carrying the original
    settlement's payment modes and latest settlement date.
    """
    amount = round_money(req.amount)
    if amount <= 0:
        raise HTTPException(status_code=400, detail="Amount must be greater than zero")

    items = await db.items.find({"ref": req.ref, "cancelled": {"$ne": True}}, {"_id": 0}).to_list(500)
    cat_data, old_dates = _collect_settled_cats(items)
    if not cat_data:
        raise HTTPException(status_code=400, detail="No settled categories found for this order")

    # Only positive receipts can be converted back to advance
    cat_received = {}
    for cat in _SETTLE_CATS:
        key, _, rec_f, _, _, _ = cat
        if key not in cat_data:
            continue
        cat_received[key] = round_money(sum(
            round_money(i.get(rec_f, 0)) for i in cat_data[key]
            if round_money(i.get(rec_f, 0)) > 0
        ))
    total_received = round_money(sum(cat_received.values()))
    if total_received <= 0:
        raise HTTPException(status_code=400, detail="No received amount available to convert")
    if amount > total_received + 0.01:
        raise HTTPException(status_code=400,
            detail=f"Cannot convert ₹{amount:.2f}: only ₹{total_received:.2f} was received in settlements")

    # Distribute the conversion across categories pro-rata by positive received
    pos_cats = [k for k, v in cat_received.items() if v > 0]
    cat_alloc = {}
    running = 0.0
    for idx, key in enumerate(pos_cats):
        if idx == len(pos_cats) - 1:
            cat_alloc[key] = round_money(amount - running)
        else:
            share = round_money((cat_received[key] / total_received) * amount)
            cat_alloc[key] = share
            running = round_money(running + share)

    bulk_ops = []
    for cat in _SETTLE_CATS:
        key, _, rec_f, pend_f, mode_f, date_f = cat
        alloc = cat_alloc.get(key, 0)
        if not alloc:
            continue
        # Only items with positive received participate; zero/negative
        # received items keep their settled state untouched.
        eligible = [i for i in cat_data[key] if round_money(i.get(rec_f, 0)) > 0]
        if not eligible:
            continue
        shares = _distribute_by_pending(
            [i.get(rec_f, 0) for i in eligible], alloc
        )
        for item, share in zip(eligible, shares):
            w = round_money(item.get(rec_f, 0))
            new_received = round_money(w - share)
            if new_received < 0 and new_received > -0.01:
                new_received = 0.0
            new_pending = round_money(round_money(item.get(pend_f, 0)) + share)
            update = {rec_f: new_received, pend_f: new_pending}
            if new_received == 0:
                # Fully un-settled — drop the Settled label and pay date
                update[mode_f] = "Pending" if round_money(new_pending) != 0 else "N/A"
                update[date_f] = "N/A"
            bulk_ops.append(UpdateOne({"id": item["id"]}, {"$set": update}))

    if bulk_ops:
        await db.items.bulk_write(bulk_ops, ordered=False)

    # Advance entry carries the original settlement's modes and latest pay date
    mode_parts = []
    for cat in _SETTLE_CATS:
        if cat[0] not in cat_data:
            continue
        for i in cat_data[cat[0]]:
            m = str(i.get(cat[4]) or "")
            if m.startswith("Settled - "):
                for part in m[len("Settled - "):].split(","):
                    part = part.strip()
                    if part and part not in mode_parts:
                        mode_parts.append(part)
    adv = {
        "id": str(uuid.uuid4()),
        "date": max(old_dates) if old_dates else date.today().isoformat(),
        "name": req.customer_name or "",
        "ref": req.ref,
        "amount": amount,
        "mode": ", ".join(mode_parts) if mode_parts else "Cash",
        "tally": False,
        "source": "conversion",
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    await db.advances.insert_one(adv)

    await audit_log(db, "settlement_convert_advance", current_user, "bill", req.ref, {
        "amount": amount,
        "items_updated": len(bulk_ops),
        "categories": list(cat_data.keys()),
    })

    return {"message": f"₹{amount:.2f} converted to advance for {req.ref}", "amount": amount}


@router.post("/settlements/delete")
async def delete_settlement(req: SettlementDeleteRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    """Void a settled order's settlement entirely.

    Every settled category reverts to its billed state (received = 0,
    pending = full amount, pay_mode = Pending/N/A). Settlement-created
    advance entries and advance-consumption adjustments for the ref are
    removed so the advance balance is restored. Advances tagged
    source="conversion" or tally=True are preserved.
    """
    items, advances = await asyncio.gather(
        db.items.find({"ref": req.ref, "cancelled": {"$ne": True}}, {"_id": 0}).to_list(500),
        db.advances.find({"ref": req.ref}, {"_id": 0}).to_list(500),
    )
    cat_data, old_dates = _collect_settled_cats(items)
    if not cat_data:
        raise HTTPException(status_code=400, detail="No settled categories found for this order")

    bulk_ops = []
    for cat in _SETTLE_CATS:
        key, amt_f, rec_f, pend_f, mode_f, date_f = cat
        if key not in cat_data:
            continue
        for item in cat_data[key]:
            amount_field = round_money(item.get(amt_f, 0))
            new_pending = amount_field
            new_mode = "Pending" if round_money(new_pending) != 0 else "N/A"
            bulk_ops.append(UpdateOne({"id": item["id"]}, {"$set": {
                rec_f: 0,
                pend_f: new_pending,
                mode_f: new_mode,
                date_f: "N/A",
            }}))

    if bulk_ops:
        await db.items.bulk_write(bulk_ops, ordered=False)

    # Remove settlement-linked advances and advance-consumption adjustments.
    # Converted advances (source="conversion") are independent customer credit
    # and are deliberately preserved.
    adv_ids = []
    for adv in advances:
        amt = round_money(adv.get("amount", 0))
        mode = adv.get("mode", "")
        src = adv.get("source")
        if src == "conversion":
            continue
        is_adjustment = amt < 0 and mode == "Adjusted"
        is_settle_adv = (
            amt > 0 and mode != "Adjusted" and not adv.get("tally")
            and (src == "settlement" or (src is None and adv.get("date") in old_dates))
        )
        if is_adjustment or is_settle_adv:
            adv_ids.append(adv["id"])
    if adv_ids:
        await db.advances.delete_many({"id": {"$in": adv_ids}})

    await audit_log(db, "settlement_delete", current_user, "bill", req.ref, {
        "categories_reverted": list(cat_data.keys()),
        "items_reverted": len(bulk_ops),
        "advances_removed": len(adv_ids),
    })

    return {
        "message": f"Settlement deleted for {req.ref}",
        "items_reverted": len(bulk_ops),
        "advances_removed": len(adv_ids),
    }

# ==========================================
# DAYBOOK
# ==========================================

