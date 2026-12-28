import { useState, useEffect, useCallback } from "react";
import {
  getItems, getItem, getAdvances, updateItem, deleteItem, createItem,
  updateAdvance, createAdvance, deleteAdvance, getGroup,
  getSettings, getPublicSettings,
  invalidateItemsCache, invalidateAdvancesCache, invalidateCustomersCache,
} from "@/api";
import { todayLocalISO } from "@/lib/fmt";
import { useToast } from "@/hooks/use-toast";
import {
  SECTIONS, ITEM_DEFAULTS, CANCEL_ZERO_PAYLOAD, computeFabric, computePending,
} from "@/lib/orderEditConfig";

/**
 * Shared order-editing subsystem used by the OrderDetailPane action buttons
 * (edit / cancel / delete). Used by both ItemsManager and Daybook so the
 * pane behaves identically on every page.
 *
 * @param {Object} opts
 * @param {Function} opts.onChanged - called after any successful mutation with
 *   `{ refs: string[], deletedRefs: string[] }`. The page should refresh its
 *   data for `refs`; `deletedRefs` were permanently removed.
 * @param {Function} opts.onOpenSettlement - `(orders: [{ref,name}]) => void`,
 *   opens the settlement panel (mismatch / re-settle prompts).
 * @param {Function} opts.getOrderName - `(ref) => string`, resolves a customer
 *   name for prompt dialogs.
 */
export function useOrderEditing({ onChanged, onOpenSettlement, getOrderName }) {
  const { toast } = useToast();

  // Settings (karigars for selects, tailoring rates for amount auto-fill,
  // article types for the tailoring section dropdown)
  const [settings, setSettings] = useState(null);
  const [tailoringRates, setTailoringRates] = useState({});
  const [articleTypeOptions, setArticleTypeOptions] = useState(
    SECTIONS.tailoring.fields.find(f => f.key === "article_type")?.options || []
  );
  useEffect(() => {
    getPublicSettings().then(res => setSettings(res.data)).catch(() => setSettings({ karigars: [] }));
    getSettings().then(res => {
      const s = res?.data || {};
      if (s.tailoring_rates) setTailoringRates(s.tailoring_rates);
      if (Array.isArray(s.article_types) && s.article_types.length > 0) {
        setArticleTypeOptions(["N/A", ...s.article_types]);
      }
    }).catch((err) => {
      toast({ title: "Error", description: err.message || "Failed to load settings", variant: "destructive" });
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Edit modal
  const [selectedSection, setSelectedSection] = useState(null);
  const [showSectionSelector, setShowSectionSelector] = useState(false);
  const [editMode, setEditMode] = useState(null);
  const [editItems, setEditItems] = useState([]);
  const [editData, setEditData] = useState({});
  const [originalData, setOriginalData] = useState({});
  const [newItemIds, setNewItemIds] = useState([]);
  const [saving, setSaving] = useState(false);
  const [advanceData, setAdvanceData] = useState({});
  const [origAdvData, setOrigAdvData] = useState({});
  const [newAdvances, setNewAdvances] = useState([]);
  const [deletedAdvances, setDeletedAdvances] = useState([]);

  // Confirms / prompts
  const [delConfirm, setDelConfirm] = useState(null);
  const [delMode, setDelMode] = useState(null);
  const [delAdvances, setDelAdvances] = useState(null);   // null = not checked yet; [] = none; [..] = leftovers
  const [delAdvSel, setDelAdvSel] = useState(() => new Set());
  const [cancelConfirm, setCancelConfirm] = useState(null);
  const [mismatchPrompt, setMismatchPrompt] = useState(null);
  const [reSettleQueue, setReSettleQueue] = useState([]);
  const reSettlePrompt = reSettleQueue[0] || null;
  const dismissReSettle = useCallback(() => setReSettleQueue(q => q.slice(1)), []);
  const setReSettlePrompt = (v) => setReSettleQueue(v ? [v] : []);

  // Group-rename prompt: renaming the customer on a grouped article leaves the
  // other members under the old name — offer to propagate the rename.
  const [grpRenameQueue, setGrpRenameQueue] = useState([]);
  const grpRenamePrompt = grpRenameQueue[0] || null;
  const dismissGrpRename = useCallback(() => setGrpRenameQueue(q => q.slice(1)), []);
  const applyGroupRename = async (p) => {
    try {
      const g = await getGroup(p.group_id);
      const oldNorm = String(p.old_name || "").trim().toLowerCase();
      const members = (g.items || []).filter(i =>
        String(i.name || "").trim().toLowerCase() === oldNorm && i.name !== p.new_name
      );
      const rs = await Promise.allSettled(members.map(i => updateItem(i.id, { name: p.new_name })));
      const ok = rs.filter(r => r.status === "fulfilled").length;
      const fail = members.length - ok;
      toast({
        title: fail === 0 ? "Group Renamed" : "Partial Rename",
        description: fail === 0
          ? `${ok} article${ok === 1 ? "" : "s"} updated to "${p.new_name}"`
          : `${ok} updated, ${fail} failed`,
        variant: fail === 0 ? "default" : "destructive",
      });
      if (ok > 0) invalidateItemsCache();
    } catch {
      toast({ title: "Error", description: "Failed to rename group members", variant: "destructive" });
    }
    dismissGrpRename();
  };

  const changed = useCallback((refs, deletedRefs = []) => {
    invalidateItemsCache();
    invalidateAdvancesCache();
    onChanged?.({ refs: refs || [], deletedRefs });
  }, [onChanged]);

  // ─── Edit handlers ────────────────────────────────────────
  const startEdit = async (sectionKey, items, mode = "item") => {
    window.dispatchEvent(new CustomEvent("modal:open"));
    setSelectedSection(sectionKey);
    setEditMode(mode);
    const itemList = Array.isArray(items) ? items : [items];
    // Batch-fetch full docs by ref (one request) instead of N individual getItem calls;
    // fall back per-item for anything missing (e.g. deleted between list and edit).
    const refs = [...new Set(itemList.map(i => i.ref).filter(Boolean))];
    let full;
    if (refs.length > 0) {
      try {
        const res = await getItems({ refs: refs.join(","), limit: 0, include_cancelled: true });
        const byId = new Map((res.data?.items || []).map(i => [i.id, i]));
        const missing = itemList.filter(i => !byId.has(i.id));
        const fetched = await Promise.all(missing.map(i => getItem(i.id).then(r => r.data).catch(() => i)));
        const fetchedMap = new Map(fetched.map(i => [i.id, i]));
        full = itemList.map(i => byId.get(i.id) || fetchedMap.get(i.id) || i);
      } catch {
        full = await Promise.all(itemList.map(i => getItem(i.id).then(r => r.data).catch(() => i)));
      }
    } else {
      full = await Promise.all(itemList.map(i => getItem(i.id).then(r => r.data).catch(() => i)));
    }
    const init = {}, orig = {};
    full.forEach(item => { init[item.id] = { ...item }; orig[item.id] = { ...item }; });
    setEditItems(full); setEditData(init); setOriginalData(orig);
    if (sectionKey === "advances" && itemList.length > 0) {
      try {
        const res = await getAdvances({ ref: itemList[0].ref });
        const list = res.data || [];
        const ai = {}, ao = {};
        list.forEach(a => { ai[a.id] = { ...a }; ao[a.id] = { ...a }; });
        setAdvanceData(ai); setOrigAdvData(ao); setNewAdvances([]); setDeletedAdvances([]);
      } catch { setAdvanceData({}); setOrigAdvData({}); }
    }
    setShowSectionSelector(false);
  };

  const closeSectionSelector = () => { setShowSectionSelector(false); setEditItems([]); };
  const openSectionSelector = () => setShowSectionSelector(true);

  const handleFieldChange = (itemId, key, value) => {
    if (key === "discount") value = Math.min(100, Math.max(0, parseFloat(value) || 0));
    setEditData(prev => {
      const u = { ...prev, [itemId]: { ...prev[itemId], [key]: value } };
      const it = u[itemId];
      if (["price","qty","discount"].includes(key))
        it.fabric_amount = computeFabric(parseFloat(it.price)||0, parseFloat(it.qty)||0, parseFloat(it.discount)||0);
      if (["fabric_amount","fabric_received","price","qty","discount"].includes(key) && key !== "fabric_pending")
        it.fabric_pending = computePending(parseFloat(it.fabric_amount)||0, parseFloat(it.fabric_received)||0);
      if (key === "article_type") {
        if (value === "N/A" || !tailoringRates[value]) {
          it.tailoring_amount = 0;
          it.labour_amount = 0;
        } else {
          it.tailoring_amount = parseFloat(tailoringRates[value].tailoring) || 0;
          it.labour_amount = parseFloat(tailoringRates[value].labour) || 0;
        }
      }
      if (["tailoring_amount","tailoring_received","article_type"].includes(key) && key !== "tailoring_pending")
        it.tailoring_pending = computePending(parseFloat(it.tailoring_amount)||0, parseFloat(it.tailoring_received)||0);
      if (["embroidery_amount","embroidery_received"].includes(key) && key !== "embroidery_pending")
        it.embroidery_pending = computePending(parseFloat(it.embroidery_amount)||0, parseFloat(it.embroidery_received)||0);
      if (["addon_amount","addon_received"].includes(key) && key !== "addon_pending")
        it.addon_pending = computePending(parseFloat(it.addon_amount)||0, parseFloat(it.addon_received)||0);
      if (key === "labour_paid" && value === "Yes" && !it.labour_pay_date)
        it.labour_pay_date = todayLocalISO();
      if (key === "emb_labour_paid" && value === "Yes" && !it.emb_labour_date)
        it.emb_labour_date = todayLocalISO();
      return u;
    });
  };

  const handleAdvChange    = (id, k, v) => setAdvanceData(p => ({ ...p, [id]: { ...p[id], [k]: v } }));
  const handleNewAdvChange = (idx, k, v) => setNewAdvances(p => { const u=[...p]; u[idx]={...u[idx],[k]:v}; return u; });
  const addNewAdvance      = () => setNewAdvances(p => [...p, { id: `new_${Date.now()}`, date: todayLocalISO(), name: editItems[0]?.name||"", ref: editItems[0]?.ref||"", amount: 0, mode: "Cash", tally: false }]);
  const removeNewAdvance   = idx => setNewAdvances(p => p.filter((_,i) => i !== idx));
  const markAdvDelete      = id => { setDeletedAdvances(p=>[...p,id]); setAdvanceData(p=>{const u={...p};delete u[id];return u;}); };

  const addNewItem = () => {
    const tempId = `new_${Date.now()}_${Math.random().toString(36).substr(2,9)}`;
    const ref = editItems[0]?.ref || "", name = editItems[0]?.name || "", date = editItems[0]?.date || todayLocalISO();
    const ni = { id:tempId, ref, name, date, barcode:"", ...ITEM_DEFAULTS };
    setEditItems(p=>[...p,ni]); setEditData(p=>({...p,[tempId]:{...ni}})); setOriginalData(p=>({...p,[tempId]:{...ni}})); setNewItemIds(p=>[...p,tempId]);
  };

  /**
   * Detects changes to settled payment amounts (fabric, tailoring, embroidery, addon).
   * Only checks sections that were previously marked as "Settled".
   * @param {Object} orig - Original item data
   * @param {Object} cur - Current/edited item data
   * @returns {Array} List of changed sections with old and new amounts
   */
  const detectSettledChanges = (orig, cur) => {
    const changedSecs = [];
    const chk = (ak, mk, label) => {
      if (!String(orig[mk]||"").startsWith("Settled")) return;
      const o = parseFloat(orig[ak])||0, n = parseFloat(cur[ak])||0;
      if (Math.abs(o-n) > 0.01) changedSecs.push({ label, oldAmt:o, newAmt:n });
    };
    chk("fabric_amount","fabric_pay_mode","Fabric"); chk("tailoring_amount","tailoring_pay_mode","Tailoring");
    chk("embroidery_amount","embroidery_pay_mode","Embroidery"); chk("addon_amount","addon_pay_mode","Add-on");
    return changedSecs;
  };

  /**
   * Detects payment mismatches where received amount exceeds the new amount.
   * Checks fabric, tailoring, embroidery, and addon sections.
   * @param {Object} orig - Original item data
   * @param {Object} cur - Current/edited item data
   * @returns {Array} List of mismatches with details
   */
  const detectMismatches = (orig, cur) => {
    const mm = [];
    const chk = (ak, rk, mk, label) => {
      const oa=parseFloat(orig[ak])||0, na=parseFloat(cur[ak])||0, r=parseFloat(orig[rk])||0;
      if (String(cur[mk]||orig[mk]||"").startsWith("Settled")) return;
      if (na < oa && na < r) mm.push({ ref:orig.ref,type:label,oldAmount:oa,newAmount:na,received:r,overage:r-na });
    };
    chk("fabric_amount","fabric_received","fabric_pay_mode","Fabric");
    chk("tailoring_amount","tailoring_received","tailoring_pay_mode","Tailoring");
    chk("embroidery_amount","embroidery_received","embroidery_pay_mode","Embroidery");
    chk("addon_amount","addon_received","addon_pay_mode","Add-on");
    return mm;
  };

  /**
   * Saves edits for items or advances based on the selected section.
   * Handles both creating new items/advances and updating existing ones.
   * Detects mismatches and settled changes to prompt user for reconciliation.
   * @returns {Promise<void>}
   */
  const saveEdits = async () => {
    setSaving(true);
    const affectedRefs = [...new Set(editItems.map(i => i.ref).filter(Boolean))];
    // Advances
    if (selectedSection === "advances") {
      const count = (results) => results.reduce((acc, r) => { acc[r.status === "fulfilled" ? "ok" : "fail"]++; return acc; }, { ok: 0, fail: 0 });
      const delResults = await Promise.allSettled(deletedAdvances.map(id => deleteAdvance(id)));
      const updResults = await Promise.allSettled(Object.entries(advanceData).map(async ([id, data]) => {
        const orig=origAdvData[id]; const ch={};
        Object.keys(data).forEach(k=>{ if(JSON.stringify(data[k])!==JSON.stringify(orig?.[k])) ch[k]=data[k]; });
        if (Object.keys(ch).length) await updateAdvance(id, ch);
      }));
      const newResults = await Promise.allSettled(newAdvances.map(a => { const {id, ...d}=a; return createAdvance(d); }));
      const { ok, fail } = [delResults, updResults, newResults].reduce((acc, rs) => {
        const c = count(rs); acc.ok += c.ok; acc.fail += c.fail; return acc;
      }, { ok: 0, fail: 0 });
      setSaving(false); setSelectedSection(null);
      setAdvanceData({}); setOrigAdvData({}); setNewAdvances([]); setDeletedAdvances([]); setEditItems([]);
      toast({ title: fail===0?"Success":"Partial Success", description: fail===0?`Advances saved`:`${fail} operations failed`, variant: fail===0?"default":"destructive" });
      changed(affectedRefs);
      return;
    }
    // Items
    let ok=0, fail=0, allMM=[], affRefs=new Set(); const reMap=new Map(); const grpMap=new Map();
    const existingIds = Object.keys(editData).filter(id => !newItemIds.includes(id));
    const existingResults = await Promise.allSettled(existingIds.map(async id => {
      const orig=originalData[id], cur=editData[id]; const ch={};
      Object.keys(cur).forEach(k=>{ if(JSON.stringify(cur[k])!==JSON.stringify(orig[k])) ch[k]=cur[k]; });
      const mm=detectMismatches(orig,cur); if(mm.length){allMM.push(...mm);affRefs.add(orig.ref);}
      const sc=detectSettledChanges(orig,cur); if(sc.length){const e2=reMap.get(orig.ref)||{ref:orig.ref,customer:orig.name,sections:[]}; e2.sections.push(...sc); reMap.set(orig.ref,e2);}
      if (ch.name !== undefined && orig.group_id && !grpMap.has(orig.group_id)) {
        grpMap.set(orig.group_id, { group_id: orig.group_id, group_name: orig.group_name || "", old_name: orig.name, new_name: ch.name });
      }
      if (Object.keys(ch).length) await updateItem(id, ch);
    }));
    existingResults.forEach(r => r.status === "fulfilled" ? ok++ : fail++);
    const newResults = await Promise.allSettled(newItemIds.map(id => editData[id] ? createItem(editData[id]) : Promise.resolve()));
    newResults.forEach(r => r.status === "fulfilled" ? ok++ : fail++);
    setSaving(false); setSelectedSection(null); setEditData({}); setOriginalData({}); setEditItems([]); setNewItemIds([]);
    if (fail === 0) {
      if (allMM.length) setMismatchPrompt({ refs: Array.from(affRefs), mismatches: allMM });
      else if (reMap.size) { setReSettleQueue([...reMap.values()]); toast({ title:"Success", description:`${ok} items saved` }); }
      else { toast({ title:"Success", description:`${ok} items saved` }); }
    } else { toast({ title:"Partial Success", description:`${fail} failed, ${ok} saved`, variant: "destructive" }); }
    if (grpMap.size) setGrpRenameQueue([...grpMap.values()]);
    invalidateItemsCache();
    changed(affectedRefs);
  };

  const handleDelete = async () => {
    if (!delConfirm) return;

    // Phase 1: before deleting, look for advance entries still linked to the
    // ref(s). If any exist, show them for per-entry keep/delete choice.
    let advIdsToDelete = [];
    if (delAdvances === null) {
      const refs = delMode === "order"
        ? [...new Set(delConfirm.items.map(i => i.ref).filter(Boolean))]
        : [delConfirm.ref].filter(Boolean);
      let leftovers = [];
      try {
        const res = await getAdvances({ refs: refs.join(",") });
        leftovers = res.data || [];
      } catch { /* if lookup fails, proceed with item deletion as before */ }
      if (leftovers.length > 0) {
        setDelAdvances(leftovers);
        setDelAdvSel(new Set(leftovers.map(a => a.id)));
        return;
      }
    } else {
      advIdsToDelete = [...delAdvSel];
    }

    try {
      let delFailed = 0;
      if (delMode === "order") {
        const rs = await Promise.allSettled(delConfirm.items.map(i => deleteItem(i.id)));
        delFailed = rs.filter(r => r.status === "rejected").length;
      } else {
        await deleteItem(delConfirm.id);
      }
      if (delFailed > 0) {
        toast({ title: "Partial Delete", description: `${delFailed} of ${delConfirm.items.length} items failed to delete`, variant: "destructive" });
      } else {
        toast({ title: "Deleted", description: delMode === "order" ? `Order ${delConfirm.ref} deleted` : "Item deleted" });
      }
      // Remove the advance entries the user chose to delete alongside.
      if (advIdsToDelete.length > 0) {
        const ars = await Promise.allSettled(advIdsToDelete.map(id => deleteAdvance(id)));
        const advFailed = ars.filter(r => r.status === "rejected").length;
        if (advFailed > 0) {
          toast({ title: "Warning", description: `${advFailed} linked advance entr${advFailed === 1 ? "y" : "ies"} could not be deleted`, variant: "destructive" });
        }
        invalidateAdvancesCache();
      }
    } catch {
      toast({ title: "Error", description: "Failed to delete", variant: "destructive" });
    }
    // Refs whose items were removed — the page should drop them from any
    // selection/pane state so they can't linger as ghosts.
    const deadRefs = delMode === "order"
      ? [...new Set(delConfirm.items.map(i => i.ref).filter(Boolean))]
      : [delConfirm.ref].filter(Boolean);
    setDelConfirm(null); setDelAdvances(null); setDelAdvSel(new Set());
    invalidateItemsCache(); invalidateCustomersCache();
    changed(deadRefs, deadRefs);
  };

  const toggleDelAdvance = (id) => {
    setDelAdvSel(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const handleCancelOrder = async (group) => {
    const zero = { ...CANCEL_ZERO_PAYLOAD, cancelled: true, cancelled_at: new Date().toISOString(), cancelled_ref: group.ref };
    const results = await Promise.allSettled(group.items.map(item => updateItem(item.id, zero)));
    const ok = results.filter(r => r.status === "fulfilled").length;
    toast({
      title: ok===group.items.length?"Cancelled":"Partial Cancel",
      description: ok===group.items.length?`Order ${group.ref} cancelled`:`${group.items.length-ok} items failed`,
      variant: ok===group.items.length?"default":"destructive"
    });
    setCancelConfirm(null); invalidateItemsCache(); changed([group.ref]);
  };

  const handleCancelItem = async (item) => {
    const zero = { ...CANCEL_ZERO_PAYLOAD, cancelled: true, cancelled_at: new Date().toISOString(), cancelled_ref: item.ref };
    try {
      await updateItem(item.id, zero);
      toast({ title: "Article Cancelled", description: `Article ${item.barcode} cancelled` });
    } catch {
      toast({ title: "Error", description: "Failed to cancel article", variant: "destructive" });
    }
    invalidateItemsCache(); changed([item.ref]);
  };

  const cancelEdit = () => {
    setSelectedSection(null);
    setEditData({});
    setOriginalData({});
    setEditItems([]);
    setNewItemIds([]);
    setAdvanceData({});
    setOrigAdvData({});
    setNewAdvances([]);
    setDeletedAdvances([]);
    setShowSectionSelector(false);
  };

  const requestDeleteItem = (item) => {
    setDelConfirm(item); setDelMode("item");
    setDelAdvances(null); setDelAdvSel(new Set());
  };

  const closeDeleteConfirm = () => {
    setDelConfirm(null); setDelAdvances(null); setDelAdvSel(new Set());
  };

  const _sf = selectedSection ? (
    selectedSection === "tailoring"
      ? { ...SECTIONS.tailoring, fields: SECTIONS.tailoring.fields.map(f => f.key === "article_type" ? { ...f, options: articleTypeOptions } : f) }
      : SECTIONS[selectedSection]
  ) : null;
  const _isAdv = _sf?.isAdvanceSection;

  return {
    // Props to spread onto <OrderDetailPane/>
    paneProps: {
      onEdit: startEdit,
      onCancelItem: handleCancelItem,
      onDeleteItem: requestDeleteItem,
    },
    // Everything <OrderEditModals/> needs
    modal: {
      showSectionSelector, closeSectionSelector, openSectionSelector,
      startEdit, editItems, editMode,
      selectedSection, _sf, _isAdv,
      editData, handleFieldChange, settings,
      advanceData, origAdvData, newAdvances, deletedAdvances,
      handleAdvChange, handleNewAdvChange, addNewAdvance, removeNewAdvance, markAdvDelete,
      addNewItem, saving, saveEdits, cancelEdit,
      delConfirm, setDelConfirm, delMode, handleDelete,
      delAdvances, delAdvSel, toggleDelAdvance, closeDeleteConfirm,
      cancelConfirm, setCancelConfirm, handleCancelOrder,
      mismatchPrompt, setMismatchPrompt,
      reSettlePrompt, setReSettlePrompt, dismissReSettle,
      grpRenamePrompt, dismissGrpRename, applyGroupRename,
      openSettlement: onOpenSettlement,
      getOrderName,
    },
  };
}
