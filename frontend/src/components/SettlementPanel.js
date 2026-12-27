import { useState, useEffect, useCallback, useMemo } from "react";
import { getBalances, getSettlementDetails, processSettlement, editSettlement, convertSettlementToAdvance, deleteSettlement, getSettings } from "@/api";
import { invalidate } from "@/lib/dataEvents";
import { fmt, todayLocalISO } from "@/lib/fmt";
import { DatePickerInput } from "@/components/DatePickerInput";
import { CurrencyDollar, X, CheckCircle, CaretDown, CaretRight } from "@phosphor-icons/react";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import BalanceTiles from "./SettlementPanel/BalanceTiles";
import PaymentModeSelector from "./SettlementPanel/PaymentModeSelector";

/**
 * SettlementPanel — multi-ref capable settlement overlay.
 * Props:
 *   orders   : array of { ref, name (customer) } — 1 or many
 *   onClose  : called on close or after successful settlement
 *   onSuccess: optional, called after settlement success for parent refresh
 *
 * Single-ref compat shim: billRef + customer props still accepted.
 */
export default function SettlementPanel({ orders: ordersProp, billRef, customer, onClose, onSuccess }) {
  // Normalise to array — stable reference so useCallback deps don't change every render
  const orders = useMemo(
    () => ordersProp ? ordersProp : billRef ? [{ ref: billRef, name: customer }] : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ordersProp, billRef, customer]
  );

  // Per-ref balance data: { [ref]: { fabric, tailoring, embroidery, addon, advance } }
  const [refBalances, setRefBalances] = useState({});
  // Per-ref existing settlement details (for settled orders): { [ref]: details }
  const [settleDetails, setSettleDetails] = useState({});
  // Per-ref corrected amount received input for settlement edits: { [ref]: string }
  const [editAmounts, setEditAmounts] = useState({});
  // Per-ref opt-in for applying settlement corrections: { [ref]: bool }
  const [editInclude, setEditInclude] = useState({});
  // Per-ref amount to convert back into advance credit: { [ref]: string }
  const [convertAmounts, setConvertAmounts] = useState({});
  // Per-ref flag to delete the entire settlement: { [ref]: bool }
  const [deleteMarks, setDeleteMarks] = useState({});
  // When true, the whole pool is routed to New Advance boxes — no settlement
  const [advanceOnly, setAdvanceOnly] = useState(false);
  const [paymentModes, setPaymentModes] = useState(["Cash", "PhonePe", "Google Pay [E]", "Google Pay [S]", "Bank Transfer"]);
  const [loading, setLoading] = useState(true);

  // Payment inputs
  const [freshPay, setFreshPay] = useState("");
  const [useAdvance, setUseAdvance] = useState(false);
  const [payDate, setPayDate] = useState(todayLocalISO());
  const [selectedModes, setSelectedModes] = useState([]);

  // Per-ref allotment: { [ref]: { fabric, tailoring, embroidery, addon, advance } }
  const [allotments, setAllotments] = useState({});

  // UI state
  const [expandedRefs, setExpandedRefs] = useState({});
  const [message, setMessage] = useState(null);
  const [saving, setSaving] = useState(false);
  const [savingProgress, setSavingProgress] = useState({ done: 0, total: 0 });

  // ── Load balances for all refs in parallel ──
  useEffect(() => {
    if (!orders.length) return;
    setLoading(true);
    const n = orders.length;
    Promise.all([
      ...orders.map(o => getBalances({ ref: o.ref }).then(r => ({ ref: o.ref, bal: r.data }))),
      ...orders.map(o => getSettlementDetails(o.ref)
        .then(r => ({ ref: o.ref, det: r.data }))
        .catch(() => ({ ref: o.ref, det: null }))),
      getSettings(),
    ]).then(results => {
      const settRes = results[results.length - 1];
      const s = settRes.data || {};
      if (Array.isArray(s.payment_modes) && s.payment_modes.length > 0) setPaymentModes(s.payment_modes);
      const balResults = results.slice(0, n);
      const detResults = results.slice(n, n * 2);
      const map = {};
      balResults.forEach(({ ref, bal }) => { map[ref] = bal; });
      setRefBalances(map);
      const detMap = {};
      const amtMap = {};
      detResults.forEach(({ ref, det }) => {
        if (det && det.is_settled) {
          detMap[ref] = det;
          amtMap[ref] = String(det.amount_received ?? "");
        }
      });
      setSettleDetails(detMap);
      setEditAmounts(amtMap);
      // Auto-include corrections only when every selected order is settled
      // (pure edit session). In mixed batches the user opts in per order.
      const allSettled = detResults.length > 0 && detResults.every(d => d.det?.is_settled);
      const incMap = {};
      Object.keys(detMap).forEach(ref => { incMap[ref] = allSettled; });
      setEditInclude(incMap);
      // In a pure edit session, default the payment date to the recorded
      // settlement date so an untouched form produces no changes.
      if (allSettled) {
        const firstDet = detResults.map(d => d.det).find(d => d?.is_settled);
        const oldDate = firstDet && Object.values(firstDet.categories || {}).map(c => c.pay_date).find(Boolean);
        if (oldDate) setPayDate(oldDate);
      }
      // Init allotments to zero
      const init = {};
      balResults.forEach(({ ref }) => {
        init[ref] = { fabric: "", tailoring: "", embroidery: "", addon: "", advance: "" };
      });
      setAllotments(init);
      // Auto-expand if single ref
      if (orders.length === 1) setExpandedRefs({ [orders[0].ref]: true });
    }).catch((err) => {
      setRefBalances({});
      setAllotments({});
      setMessage({ type: "error", text: err.message || "Failed to load settlement balances" });
    }).finally(() => setLoading(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orders.map(o => o.ref).join(",")]);

  // ── Aggregated totals ──
  const aggBalances = useMemo(() => Object.values(refBalances || {}).reduce(
    (acc, b) => ({
      fabric:     acc.fabric     + (b.fabric     || 0),
      tailoring:  acc.tailoring  + (b.tailoring  || 0),
      embroidery: acc.embroidery + (b.embroidery || 0),
      addon:      acc.addon      + (b.addon      || 0),
      advance:    acc.advance    + (b.advance     || 0),
    }),
    { fabric: 0, tailoring: 0, embroidery: 0, addon: 0, advance: 0 }
  ), [refBalances]);
  const totalPending = aggBalances.fabric + aggBalances.tailoring + aggBalances.embroidery + aggBalances.addon;
  const freshNumTop = parseFloat(freshPay) || 0;
  const totalPool    = freshNumTop < 0 ? freshNumTop : freshNumTop + (useAdvance ? aggBalances.advance : 0);
  const totalAlloc   = useMemo(() => Object.values(allotments || {}).reduce((sum, a) =>
    sum + (parseFloat(a.fabric) || 0) + (parseFloat(a.tailoring) || 0) +
          (parseFloat(a.embroidery) || 0) + (parseFloat(a.addon) || 0) + (parseFloat(a.advance) || 0), 0),
  [allotments]);

  const toggleMode = (m) => setSelectedModes(prev => prev.includes(m) ? prev.filter(x => x !== m) : [...prev, m]);
  const toggleRef  = (ref) => setExpandedRefs(prev => ({ ...prev, [ref]: !prev[ref] }));

  const setRefAllot = (ref, field, val) =>
    setAllotments(prev => ({ ...prev, [ref]: { ...prev[ref], [field]: val } }));

  // Move an order's category allocations into its New Advance box
  const moveToAdvance = (ref) => {
    setAllotments(prev => {
      const a = prev[ref] || {};
      const catSum = ["fabric", "tailoring", "embroidery", "addon"]
        .reduce((s, k) => s + (parseFloat(a[k]) || 0), 0);
      const advExisting = parseFloat(a.advance) || 0;
      const total = Math.round((catSum + advExisting) * 100) / 100;
      return {
        ...prev,
        [ref]: { fabric: "", tailoring: "", embroidery: "", addon: "", advance: total !== 0 ? String(total) : "" },
      };
    });
  };

  // ── Auto-distribute across all refs proportionally ──
  const autoDistribute = useCallback((pool) => {
    const p = pool !== undefined ? pool : totalPool;
    if (p === 0) return;
    const sign = Math.sign(p);
    const sections = ["fabric", "tailoring", "embroidery", "addon"];
    const refTotals = orders.map(o => ({
      ref: o.ref,
      bal: sections.reduce((s, k) => s + (refBalances[o.ref]?.[k] || 0), 0),
    })).filter(r => Math.sign(r.bal) === sign);
    const grandPending = refTotals.reduce((s, r) => s + r.bal, 0);
    if (grandPending === 0) return;

    const newAllot = { ...allotments };
    let running = 0;
    refTotals.forEach((r, ri) => {
      const refShare = ri === refTotals.length - 1
        ? Math.round(p - running)
        : Math.round(p * (r.bal / grandPending));
      running += refShare;
      const refBal = refBalances[r.ref] || {};
      const refSections = sections.map(k => ({ k, v: refBal[k] || 0 })).filter(x => Math.sign(x.v) === sign);
      const refPend = refSections.reduce((s, x) => s + x.v, 0);
      if (refPend === 0) return;
      let sRunning = 0;
      const newRef = { ...newAllot[r.ref] };
      refSections.forEach((x, si) => {
        const share = si === refSections.length - 1
          ? Math.round(refShare - sRunning)
          : Math.round(refShare * (x.v / refPend));
        sRunning += share;
        newRef[x.k] = String(share);
      });
      sections.filter(k => Math.sign(refBal[k] || 0) !== sign).forEach(k => { newRef[k] = ""; });
      newRef.advance = "";
      newAllot[r.ref] = newRef;
    });
    setAllotments(newAllot);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refBalances, totalPool, orders, allotments]);

  // Auto-distribute "Amount Received" across opted-in settled orders pro-rata
  // by order outstanding. Per-order boxes remain editable afterwards.
  useEffect(() => {
    if (loading || advanceOnly) return;
    // Only auto-fill in a pure edit session — if any order still has pending
    // balances, freshPay belongs to the new settlements and edits stay manual.
    const hasPendingWork = orders.some(o => {
      const b = refBalances[o.ref] || {};
      return [b.fabric, b.tailoring, b.embroidery, b.addon].some(v => (v || 0) !== 0);
    });
    if (hasPendingWork) return;
    const targets = orders.filter(o => settleDetails[o.ref]?.is_settled && editInclude[o.ref] !== false);
    if (targets.length === 0) return;
    const pool = parseFloat(freshPay) || 0;
    if (pool <= 0) return;
    // Each order's advance usage reduces the fresh money it needs:
    // categoryPool = freshPay + Σ advanceUsed − Σ newAdvance, split pro-rata
    // by outstanding; fresh_i = categoryShare_i + newAdvance_i − advanceUsed_i
    const meta = targets.map(o => {
      const d = settleDetails[o.ref];
      return { ref: o.ref, w: orderOutstanding(o.ref), adv: d.advance_used || 0, newAdv: d.new_advance || 0 };
    });
    const grand = meta.reduce((s, x) => s + x.w, 0);
    if (grand <= 0) return;
    const advTotal = meta.reduce((s, x) => s + x.adv, 0);
    const newTotal = meta.reduce((s, x) => s + x.newAdv, 0);
    const catPool = pool + advTotal - newTotal;

    const catShares = {};
    let running = 0;
    meta.forEach((x, i) => {
      catShares[x.ref] = i === meta.length - 1
        ? Math.round(catPool - running)
        : Math.round(catPool * (x.w / grand));
      running += catShares[x.ref];
    });

    // fresh_i = catShare_i + newAdv_i − adv_i, clamped ≥ 0 and reconciled to pool
    const fresh = meta.map(x => Math.max(0, Math.round((catShares[x.ref] + x.newAdv - x.adv) * 100) / 100));
    for (let iter = 0; iter < 10; iter++) {
      const sum = Math.round(fresh.reduce((s, v) => s + v, 0) * 100) / 100;
      const diff = Math.round((pool - sum) * 100) / 100;
      if (Math.abs(diff) < 0.005) break;
      const posIdx = fresh.map((v, i) => v > 0 ? i : -1).filter(i => i >= 0);
      if (posIdx.length === 0) break;
      const wsum = posIdx.reduce((s, i) => s + meta[i].w, 0);
      if (wsum <= 0) break;
      let r = 0;
      posIdx.forEach((idx, k) => {
        const add = k === posIdx.length - 1 ? diff - r : Math.round((meta[idx].w / wsum) * diff * 100) / 100;
        r = Math.round((r + add) * 100) / 100;
        fresh[idx] = Math.max(0, Math.round((fresh[idx] + add) * 100) / 100);
      });
    }

    setEditAmounts(prev => {
      const next = { ...prev };
      meta.forEach((x, i) => { next[x.ref] = String(fresh[i]); });
      return next;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [freshPay, loading, settleDetails, editInclude, refBalances, advanceOnly]);

  useEffect(() => {
    if (loading || advanceOnly) return;
    const pool = availableSettlePool();
    if (pool !== 0) autoDistribute(pool);
    else setAllotments(prev => {
      const reset = {};
      Object.keys(prev).forEach(ref => {
        reset[ref] = { fabric: "", tailoring: "", embroidery: "", addon: "", advance: "" };
      });
      return reset;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [freshPay, useAdvance, loading, editAmounts, editInclude, settleDetails, advanceOnly]);

  // Advance-only mode: route the whole fresh-payment pool into each order's
  // New Advance box, split pro-rata by pending balance (equal split as
  // fallback). Category boxes and use-advance are bypassed entirely.
  useEffect(() => {
    if (!advanceOnly || loading) return;
    const pool = parseFloat(freshPay) || 0;
    const weights = orders.map(o => ({
      ref: o.ref,
      w: ["fabric", "tailoring", "embroidery", "addon"]
        .reduce((s, k) => s + (refBalances[o.ref]?.[k] || 0), 0),
    }));
    const positive = weights.map((x, i) => ({ ...x, i })).filter(x => x.w > 0);
    const grand = positive.reduce((s, x) => s + x.w, 0);
    const shares = {};
    if (pool !== 0) {
      if (grand > 0) {
        let running = 0;
        positive.forEach((x, idx) => {
          shares[x.ref] = idx === positive.length - 1
            ? Math.round(pool - running)
            : Math.round(pool * (x.w / grand));
          running += shares[x.ref];
        });
      } else {
        const each = Math.round(pool / orders.length);
        orders.forEach((o, i) => {
          shares[o.ref] = i === orders.length - 1 ? pool - each * (orders.length - 1) : each;
        });
      }
    }
    setAllotments(prev => {
      const next = { ...prev };
      orders.forEach(o => {
        next[o.ref] = { fabric: "", tailoring: "", embroidery: "", addon: "", advance: shares[o.ref] ? String(shares[o.ref]) : "" };
      });
      return next;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [advanceOnly, freshPay, loading, refBalances]);

  // ── Settlement edit helpers ──
  const getEditMeta = (ref) => {
    const det = settleDetails[ref];
    if (!det?.is_settled) return null;
    const cats = Object.values(det.categories || {});
    const oldDate = cats.map(c => c.pay_date).find(Boolean) || "";
    const oldModeStr = (cats.map(c => c.pay_mode).find(Boolean) || "").replace(/^Settled\s*-\s*/i, "");
    const oldModes = oldModeStr ? oldModeStr.split(",").map(m => m.trim()).filter(Boolean).sort() : [];
    return { det, oldDate, oldModes };
  };

  // True only when the correction actually changes something vs recorded settlement
  const isEditDirty = (o) => {
    const meta = getEditMeta(o.ref);
    if (!meta) return false;
    const amtStr = editAmounts[o.ref];
    if (amtStr === undefined || amtStr === "") return false;
    const amt = Math.max(0, parseFloat(amtStr) || 0);
    const amtDirty = Math.abs(amt - (meta.det.amount_received || 0)) > 0.005;
    const dateDirty = payDate !== meta.oldDate;
    const modesDirty = JSON.stringify([...selectedModes].sort()) !== JSON.stringify(meta.oldModes);
    return amtDirty || dateDirty || modesDirty;
  };

  const isEditActive = (o) =>
    settleDetails[o.ref]?.is_settled && editInclude[o.ref] !== false && isEditDirty(o);

  // Total outstanding (billed amount) of a settled order across categories
  const orderOutstanding = (ref) =>
    Object.values(settleDetails[ref]?.categories || {}).reduce((s, c) => s + (c.amount || 0), 0);

  // Fresh payment reserved by settlement edits whose corrected amount differs
  // from the recorded one. Date/modes-only edits reserve nothing.
  const reservedEditFresh = () => orders.reduce((sum, o) => {
    const det = settleDetails[o.ref];
    if (!det?.is_settled || editInclude[o.ref] === false) return sum;
    const amtStr = editAmounts[o.ref];
    if (amtStr === undefined || amtStr === "") return sum;
    const amt = Math.max(0, parseFloat(amtStr) || 0);
    if (Math.abs(amt - (det.amount_received || 0)) <= 0.005) return sum;
    return sum + amt;
  }, 0);

  // Fresh payment + advance left for NEW settlements after edits reserve their share.
  // A negative Amount Received is a payout (refund/credit settlement) — it flows
  // through as a negative pool and cannot be combined with advance credit.
  const availableSettlePool = () => {
    const fresh = parseFloat(freshPay) || 0;
    if (fresh < 0) return fresh;
    return Math.max(0, fresh - reservedEditFresh()) + (useAdvance ? aggBalances.advance : 0);
  };

  // ── Submit — settlements/edits in parallel, convert/delete sequentially ──
  const handleSubmit = async () => {
    if (Math.abs(totalAlloc) < 0.005 && !hasPendingOps) { setMessage({ type: "error", text: "Allocate at least some amount" }); return; }

    const freshPayTotal = parseFloat(freshPay) || 0;
    // Fresh payment reserved by active settlement edits is unavailable to new settlements.
    // A negative Amount Received is a payout — it passes through unclamped (advance can't fund it).
    const settleFreshPool = advanceOnly
      ? freshPayTotal
      : (freshPayTotal < 0 ? freshPayTotal : Math.max(0, freshPayTotal - reservedEditFresh()));
    const orderedFresh = {};
    const orderedAdvance = {};
    const eligible = orders.filter(o => {
      if (deleteMarks[o.ref]) return false;
      const a = allotments[o.ref] || {};
      return ["fabric","tailoring","embroidery","addon","advance"].some(k => (parseFloat(a[k]) || 0) !== 0);
    });

    // Distribute fresh payment pro-rata within each sign group — a positive
    // pool funds positive allocations, a negative pool (payout/refund) funds
    // negative ones. Orders in the unfunded group get 0 and the backend
    // validates the shortfall per order.
    const allocOf = (o) => ["fabric","tailoring","embroidery","addon","advance"].reduce(
      (s, k) => s + (parseFloat(allotments[o.ref]?.[k]) || 0), 0
    );
    const distributeFresh = (pool, group) => {
      const total = group.reduce((s, o) => s + allocOf(o), 0);
      if (group.length === 0 || total === 0) return;
      let running = 0;
      group.forEach((o, idx) => {
        orderedFresh[o.ref] = idx === group.length - 1
          ? pool - running
          : Math.round((allocOf(o) / total) * pool);
        running += orderedFresh[o.ref];
      });
    };
    const freshNum = parseFloat(freshPay) || 0;
    if (settleFreshPool >= 0) distributeFresh(settleFreshPool, eligible.filter(o => allocOf(o) >= 0));
    else distributeFresh(settleFreshPool, eligible.filter(o => allocOf(o) < 0));
    eligible.forEach(o => { if (!(o.ref in orderedFresh)) orderedFresh[o.ref] = 0; });

    eligible.forEach(o => {
      // Advance credit can only fund positive settlements, never a payout
      const refAdvance = Math.max(0, refBalances[o.ref]?.advance || 0);
      orderedAdvance[o.ref] = (useAdvance && !advanceOnly && freshNum >= 0) ? Math.round(refAdvance * 100) / 100 : 0;
    });

    // Settlement edits for already-settled orders (opted-in AND actually changed);
    // delete-marked orders are excluded — delete wins over edit/convert.
    // Advance-only mode suppresses edits entirely: the pool is pure prepayment.
    const editTargets = advanceOnly ? [] : orders.filter(o => isEditActive(o) && !deleteMarks[o.ref]);
    // Payment modes are only required when money actually moves through
    // settlements/edits — convert-to-advance and delete derive modes/date
    // from the recorded settlement on the backend.
    if ((eligible.length > 0 || editTargets.length > 0) && selectedModes.length === 0) {
      setMessage({ type: "error", text: "Select at least one payment mode" });
      return;
    }
    if (pendingDeletes.length > 0 && !window.confirm(
      `Delete settlement for ${pendingDeletes.map(o => o.ref).join(", ")}? ` +
      `Settled categories return to pending and settlement advances are removed. This cannot be undone.`
    )) return;

    setSaving(true);
    const track = (p) => p
      .then(r => { setSavingProgress(pr => ({ ...pr, done: pr.done + 1 })); return r; })
      .catch(e => { setSavingProgress(pr => ({ ...pr, done: pr.done + 1 })); throw e; });

    const ops = eligible.map(o => {
      const a = allotments[o.ref] || {};
      const freshForOrder = orderedFresh[o.ref] || 0;
      const advanceForOrder = orderedAdvance[o.ref] || 0;
      return track(processSettlement({
        customer_name: o.name,
        ref: o.ref,
        payment_date: payDate,
        payment_modes: selectedModes,
        fresh_payment: freshForOrder,
        use_advance: useAdvance && !advanceOnly && freshNum >= 0,
        advance_amount: advanceForOrder,
        allot_fabric:     parseFloat(a.fabric)    || 0,
        allot_tailoring:  parseFloat(a.tailoring) || 0,
        allot_embroidery: parseFloat(a.embroidery)|| 0,
        allot_addon:      parseFloat(a.addon)     || 0,
        allot_advance:    parseFloat(a.advance)   || 0,
      }));
    });

    // Settlement edits for already-settled orders (opted-in AND actually changed)
    editTargets.forEach(o => {
      const amtStr = editAmounts[o.ref];
      ops.push(track(editSettlement({
        customer_name: o.name,
        ref: o.ref,
        payment_date: payDate,
        payment_modes: selectedModes,
        amount_received: Math.max(0, parseFloat(amtStr) || 0),
      })));
    });

    // Convert-to-advance and delete-settlement run sequentially AFTER the
    // parallel batch — they read-modify-write the same item docs, so running
    // them concurrently with edits on the same ref could lose updates.
    const seqOps = [];
    pendingConverts.forEach(o => seqOps.push(() =>
      convertSettlementToAdvance({
        customer_name: o.name,
        ref: o.ref,
        amount: parseFloat(convertAmounts[o.ref]),
      })
    ));
    pendingDeletes.forEach(o => seqOps.push(() =>
      deleteSettlement({ customer_name: o.name, ref: o.ref })
    ));

    const totalOps = ops.length + seqOps.length;
    setSavingProgress({ done: 0, total: totalOps });
    const results = await Promise.allSettled(ops);
    let seqFailed = 0;
    for (const fn of seqOps) {
      try { await track(fn()); } catch (e) { seqFailed++; }
    }
    const failed = results.filter(r => r.status === "rejected").length + seqFailed;
    invalidate("dashboard");
    invalidate("daybook");
    if (failed > 0) {
      setMessage({ type: "error", text: `${failed} operation(s) failed. Rest processed.` });
      setSaving(false);
    } else {
      setMessage({ type: "success", text: `${totalOps} operation(s) processed!` });
      setSaving(false); // Critical: Reset before closing
      onSuccess?.();
      setTimeout(() => onClose(), 1400);
    }
  };

  const isMulti = orders.length > 1;
  const hasPendingEdits = !advanceOnly && orders.some(o => isEditActive(o) && !deleteMarks[o.ref]);
  const pendingDeletes = orders.filter(o => deleteMarks[o.ref]);
  const pendingConverts = orders.filter(o => !deleteMarks[o.ref] && (parseFloat(convertAmounts[o.ref]) || 0) > 0);
  const hasPendingOps = hasPendingEdits || pendingConverts.length > 0 || pendingDeletes.length > 0;
  // Payment modes are required only when money moves through settlements or
  // settlement edits — convert/delete derive modes from the recorded settlement.
  const needsModes = Math.abs(totalAlloc) >= 0.005 || hasPendingEdits;
  const trapRef = useFocusTrap(true);

  return (
    <div className="fixed inset-0 bg-black/60 z-[60] flex items-end sm:items-center justify-center p-0 sm:p-4" onClick={onClose}>
      <div
        ref={trapRef}
        className="bg-[var(--surface)] border border-[var(--border-subtle)] rounded-t-lg sm:rounded-sm shadow-2xl w-full sm:max-w-xl max-h-[78vh] flex flex-col"
        onClick={e => e.stopPropagation()}
      >
        {/* Drag handle for mobile bottom sheet */}
        <div className="w-8 h-1 rounded-full bg-[var(--border-strong)] mx-auto mt-2 mb-1 cursor-grab active:cursor-grabbing" />

        {/* ── Header ── */}
        <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-start justify-between flex-shrink-0 bg-[#C86B4D08]">
          <div className="min-w-0">
            <h3 className="font-heading text-base font-medium">Collect Payment</h3>
            <p className="text-xs text-[var(--text-secondary)] mt-0.5 truncate">
              {isMulti
                ? <><span className="font-medium text-[var(--brand)]">{orders.length} orders</span> · ₹{fmt(totalPending)} pending</>
                : <><span className="font-mono font-medium text-[var(--brand)]">{orders[0]?.ref}</span><span className="mx-1.5 text-[var(--border-strong)]">·</span>{orders[0]?.name}</>
              }
            </p>
          </div>
          <button onClick={onClose} className="p-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg)] rounded-sm transition-colors flex-shrink-0 ml-3" aria-label="Close settlement panel">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {/* ── Body ── */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {loading ? (
            <div className="py-10 flex flex-col items-center gap-3 text-[var(--text-secondary)]">
              <div className="w-6 h-6 border-2 border-[var(--brand)] border-t-transparent rounded-full animate-spin" />
              <span className="text-sm">Loading balances…</span>
            </div>
          ) : (
            <>
              {message && (
                <div className={`p-3 rounded-sm text-sm flex items-start gap-2 ${message.type === "success" ? "bg-[#455D4A10] border border-[var(--success)] text-[var(--success)]" : "bg-[#9E473D10] border border-[var(--error)] text-[var(--error)]"}`}>
                  {message.type === "success" && <CheckCircle size={15} weight="fill" className="flex-shrink-0 mt-0.5" aria-hidden="true" />}
                  {message.text}
                </div>
              )}

              {/* ── Aggregated balance tiles ── */}
              <BalanceTiles aggBalances={aggBalances} totalPending={totalPending} isMulti={isMulti} />

              {/* ── Payment Date + Fresh Amount ── */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-[10px] uppercase tracking-[0.2em] font-semibold text-[var(--text-secondary)] block mb-1.5">Payment Date</label>
                  <DatePickerInput value={payDate} onChange={setPayDate} placeholder="Payment date" />
                </div>
                <div>
                  <label className="text-[10px] uppercase tracking-[0.2em] font-semibold text-[var(--text-secondary)] block mb-1.5">Amount Received <span className="text-[var(--error)]">*</span></label>
                  <input type="number" value={freshPay} onChange={e => setFreshPay(e.target.value)}
                    placeholder="₹ 0"
                    className="w-full h-10 px-3 py-2 text-sm border border-[var(--border-subtle)] rounded-lg focus:outline-none focus:ring-1 focus:ring-[var(--brand)] bg-[var(--surface)]" />
                </div>
              </div>

              {/* Use Advance */}
              {aggBalances.advance > 0 && (
                <label className={`flex items-center gap-3 p-2.5 rounded-sm transition-colors -mx-1 px-1 ${advanceOnly ? "opacity-40 cursor-not-allowed" : "cursor-pointer hover:bg-[var(--bg)]"}`}>
                  <input type="checkbox" checked={useAdvance} onChange={e => setUseAdvance(e.target.checked)} disabled={advanceOnly} className="w-4 h-4 accent-[var(--brand)]" />
                  <span className="text-sm">Apply advance credit (₹{fmt(aggBalances.advance)})</span>
                </label>
              )}

              {/* Record as advance only — routes the whole pool to New Advance,
                  nothing is settled. Use when the money is a prepayment. */}
              <label className="flex items-center gap-3 cursor-pointer p-2.5 rounded-sm hover:bg-[var(--bg)] transition-colors -mx-1 px-1 border border-dashed border-[var(--border-subtle)]">
                <input
                  type="checkbox" checked={advanceOnly}
                  onChange={e => { setAdvanceOnly(e.target.checked); if (e.target.checked) setUseAdvance(false); }}
                  className="w-4 h-4 accent-[var(--brand)]"
                />
                <span className="text-sm">Record as advance only <span className="text-[var(--text-secondary)]">(don't settle any order)</span></span>
              </label>

              {/* ── Per-ref allotment ── */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <p className="text-[10px] uppercase tracking-[0.2em] font-semibold text-[var(--text-secondary)]">Allocate by Order</p>
                  <button onClick={() => autoDistribute(availableSettlePool())} disabled={advanceOnly || availableSettlePool() === 0}
                    className="text-xs text-[var(--brand)] hover:underline disabled:opacity-40 transition-opacity">
                    Auto-distribute
                  </button>
                </div>

                <div className="space-y-2 max-h-[300px] overflow-y-auto custom-scrollbar pr-1">
                  {orders.map(o => {
                    const bal = refBalances[o.ref] || {};
                    const a   = allotments[o.ref]  || {};
                    const refPend = (bal.fabric || 0) + (bal.tailoring || 0) + (bal.embroidery || 0) + (bal.addon || 0);
                    const refAlloc = (parseFloat(a.fabric) || 0) + (parseFloat(a.tailoring) || 0) + (parseFloat(a.embroidery) || 0) + (parseFloat(a.addon) || 0) + (parseFloat(a.advance) || 0);
                    const isExpanded = expandedRefs[o.ref];
                    return (
                      <div key={o.ref} className="border border-[var(--border-subtle)] rounded-sm overflow-hidden">
                        {/* Ref header row */}
                        <button
                          className="w-full flex items-center gap-2 px-3 py-2.5 text-left hover:bg-[var(--bg)] transition-colors"
                          onClick={() => toggleRef(o.ref)}
                        >
                          <span className="text-[var(--text-secondary)] flex-shrink-0">
                            {isExpanded ? <CaretDown size={12} aria-hidden="true" /> : <CaretRight size={12} aria-hidden="true" />}
                          </span>
                          <span className="font-mono text-xs text-[var(--brand)] font-medium">{o.ref}</span>
                          <span className="text-xs text-[var(--text-secondary)] truncate flex-1">{o.name}</span>
                          <span className="font-mono text-xs text-[var(--warning)] flex-shrink-0">₹{fmt(refPend)}</span>
                          {refAlloc !== 0 && (
                            <span className="font-mono text-xs text-[var(--success)] flex-shrink-0">→ ₹{fmt(refAlloc)}</span>
                          )}
                        </button>

                        {/* Existing settlement — editable correction */}
                        {settleDetails[o.ref]?.is_settled && (() => {
                          const meta = getEditMeta(o.ref);
                          const det = meta.det;
                          const oldDate = meta.oldDate;
                          const oldMode = meta.oldModes.join(", ");
                          const included = editInclude[o.ref] !== false;
                          const dirty = isEditDirty(o);
                          const deleting = !!deleteMarks[o.ref];
                          return (
                            <div className="border-t border-[var(--border-subtle)] bg-[var(--bg)] px-3 py-3 space-y-2">
                              <label className="flex items-center gap-2 cursor-pointer">
                                <input
                                  type="checkbox" checked={deleting}
                                  onChange={e => setDeleteMarks(prev => ({ ...prev, [o.ref]: e.target.checked }))}
                                  className="w-3.5 h-3.5 accent-[var(--error)]"
                                />
                                <span className="text-[10px] uppercase tracking-[0.2em] font-semibold text-[var(--error)]">Delete settlement entirely</span>
                              </label>
                              {deleting ? (
                                <p className="text-[10px] text-[var(--error)]">
                                  All settled categories return to pending. Settlement-collected advances and advance usage are removed. This cannot be undone.
                                </p>
                              ) : (
                                <>
                              <label className="flex items-center gap-2 cursor-pointer">
                                <input
                                  type="checkbox" checked={included}
                                  onChange={e => setEditInclude(prev => ({ ...prev, [o.ref]: e.target.checked }))}
                                  className="w-3.5 h-3.5 accent-[var(--brand)]"
                                />
                                <span className="text-[10px] uppercase tracking-[0.2em] font-semibold text-[var(--text-secondary)]">Existing Settlement — apply correction</span>
                              </label>
                              <div className="text-xs text-[var(--text-secondary)] space-y-0.5">
                                <p>Date: <span className="font-mono text-[var(--text-primary)]">{oldDate || "—"}</span>{oldMode && <span className="mx-1.5 text-[var(--border-strong)]">·</span>}Modes: <span className="text-[var(--text-primary)]">{oldMode || "—"}</span></p>
                                <p>Received: <span className="font-mono text-[var(--text-primary)]">₹{fmt(det.amount_received)}</span>
                                  {(det.advance_used > 0 || det.new_advance > 0) && (
                                    <span className="text-[var(--text-secondary)]">
                                      {" "}(advance used ₹{fmt(det.advance_used)}{det.new_advance > 0 ? `, new advance ₹{fmt(det.new_advance)}` : ""})
                                    </span>
                                  )}
                                </p>
                              </div>
                              <div className="flex items-center gap-2">
                                <label className="w-40 text-[10px] uppercase tracking-[0.2em] font-semibold text-[var(--text-secondary)] flex-shrink-0">Corrected Amount Received</label>
                                <input
                                  type="number" value={editAmounts[o.ref] ?? ""} placeholder="0"
                                  onChange={e => setEditAmounts(prev => ({ ...prev, [o.ref]: e.target.value }))}
                                  className="flex-1 h-10 px-2.5 py-2 text-sm border border-[var(--border-subtle)] rounded-lg focus:outline-none focus:ring-1 focus:ring-[var(--brand)] bg-[var(--surface)]"
                                />
                              </div>
                              <div className="flex items-center gap-2">
                                <label className="w-40 text-[10px] uppercase tracking-[0.2em] font-semibold text-[var(--text-secondary)] flex-shrink-0">Convert to Advance</label>
                                <input
                                  type="number" value={convertAmounts[o.ref] ?? ""} placeholder="0"
                                  onChange={e => setConvertAmounts(prev => ({ ...prev, [o.ref]: e.target.value }))}
                                  className="flex-1 h-10 px-2.5 py-2 text-sm border border-[var(--border-subtle)] rounded-lg focus:outline-none focus:ring-1 focus:ring-[var(--brand)] bg-[var(--surface)]"
                                />
                              </div>
                              <p className="text-[10px] text-[var(--text-secondary)]">
                                {included
                                  ? (dirty
                                    ? "Auto-filled from Amount Received — edit to override. Payment date & modes above will be applied."
                                    : "No changes detected — settlement will be left as is.")
                                  : "Unticked — this settlement won't be modified."}
                                {" "}Convert moves received money back into advance credit (keeps the settlement's date & modes).
                              </p>
                                </>
                              )}
                            </div>
                          );
                        })()}

                        {/* Per-section inputs */}
                        {isExpanded && (
                          <div className="border-t border-[var(--border-subtle)] bg-[var(--bg)] px-3 py-3 space-y-2">
                            {!advanceOnly && (
                              <button
                                onClick={() => moveToAdvance(o.ref)}
                                className="text-[10px] px-2 py-1 text-[var(--brand)] border border-[var(--brand)]/40 rounded-sm hover:bg-[#C86B4D10] transition-colors"
                              >Move allocations to Advance</button>
                            )}
                            {[
                              { key: "fabric",     label: "Fabric" },
                              { key: "tailoring",  label: "Tailoring" },
                              { key: "embroidery", label: "Embroidery" },
                              { key: "addon",      label: "Add-on" },
                              { key: "advance",    label: "New Advance", noBalance: true },
                            ].filter(s => s.noBalance || (bal[s.key] || 0) !== 0).map(s => (
                              <div key={s.key} className="flex items-center gap-2">
                                <label className={`w-20 text-[10px] uppercase tracking-[0.2em] font-semibold flex-shrink-0 ${advanceOnly && s.key !== "advance" ? "text-[var(--text-secondary)] opacity-50" : "text-[var(--text-secondary)]"}`}>{s.label}</label>
                                <input
                                  type="number" value={a[s.key] || ""} placeholder="0"
                                  onChange={e => setRefAllot(o.ref, s.key, e.target.value)}
                                  disabled={advanceOnly && s.key !== "advance"}
                                  className="flex-1 h-10 px-2.5 py-2 text-sm border border-[var(--border-subtle)] rounded-lg focus:outline-none focus:ring-1 focus:ring-[var(--brand)] bg-[var(--surface)] disabled:opacity-50"
                                />
                                {!s.noBalance && (bal[s.key] || 0) !== 0 && (
                                  <button
                                    onClick={() => setRefAllot(o.ref, s.key, String(bal[s.key]))}
                                    disabled={advanceOnly}
                                    className="flex-shrink-0 text-[10px] px-2 py-1 text-[var(--brand)] border border-[var(--brand)]/40 rounded-sm hover:bg-[#C86B4D10] transition-colors whitespace-nowrap disabled:opacity-40"
                                  >Full</button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* ── Summary bar ── */}
              <div className="p-3 bg-[var(--bg)] rounded-sm border border-[var(--border-subtle)] grid grid-cols-3 gap-2 text-center">
                {[
                  { label: "Pending",   val: fmt(totalPending), color: "var(--warning)" },
                  { label: "Pool",      val: fmt(totalPool),    color: "var(--text-primary)" },
                  { label: "Allocated", val: fmt(totalAlloc),   color: Math.abs(totalAlloc - totalPool) > 1 ? "var(--warning)" : "var(--success)" },
                ].map(s => (
                  <div key={s.label}>
                    <p className="text-[9px] uppercase tracking-[0.15em] text-[var(--text-secondary)]">{s.label}</p>
                    <p className="font-mono text-sm font-semibold mt-0.5" style={{ color: s.color }}>₹{s.val}</p>
                  </div>
                ))}
              </div>

              {/* ── Payment Modes ── */}
              <PaymentModeSelector paymentModes={paymentModes} selectedModes={selectedModes} toggleMode={toggleMode} totalAlloc={totalAlloc} />
            </>
          )}
        </div>

        {/* ── Footer ── */}
        {!loading && (
          <div className="px-5 py-4 border-t border-[var(--border-subtle)] flex items-center gap-3 flex-shrink-0 bg-[var(--bg)]">
            {saving && (
              <span className="text-xs text-[var(--text-secondary)] flex-1">
                Processing {savingProgress.done}/{savingProgress.total}…
              </span>
            )}
            {!saving && <div className="flex-1" />}
            <button onClick={onClose} className="px-4 py-2 text-sm border border-[var(--border-subtle)] rounded-sm hover:bg-[var(--surface)] transition-colors" aria-label="Cancel settlement">
              Cancel
            </button>
            <button
              onClick={handleSubmit}
              disabled={saving || (Math.abs(totalAlloc) < 0.005 && !hasPendingOps) || (needsModes && selectedModes.length === 0)}
              className="px-5 py-2 text-sm bg-[var(--brand)] text-white rounded-sm hover:bg-[var(--brand-hover)] disabled:opacity-50 flex items-center gap-2 transition-colors font-medium"
            >
              {saving
                ? <><div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />Processing…</>
                : <><CurrencyDollar size={15} weight="bold" aria-hidden="true" />Process {orders.length > 1 ? `${orders.length} Settlements` : "Settlement"}</>
              }
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
