import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useLocation } from "react-router-dom";
import { FixedSizeList } from "react-window";
import {
  getItems, getAdvances,
  invalidateItemsCache, invalidateAdvancesCache,
  searchItems, getCustomers,
  getInvoiceUrl,
} from "@/api";
import { fmt } from "@/lib/fmt";
import { DatePickerInput } from "@/components/DatePickerInput";
import {
  Printer, Check, Plus,
  Scissors, Tag, Copy, ArrowsClockwise, Package, Wallet
} from "@phosphor-icons/react";
import { useToast } from "@/hooks/use-toast";
import InvoiceModal from "@/components/InvoiceModal";
import InvoiceFormatDialog from "@/components/InvoiceFormatDialog";
import SettlementPanel from "@/components/SettlementPanel";
import OrderDetailPane from "@/components/OrderDetailPane";
import OrderEditModals from "@/components/OrderEditModals";
import { useOrderEditing } from "@/hooks/useOrderEditing";
import { TailoringOverlay, AddOnOverlay } from "@/components/OrderOverlays";
import { ItemsFilterBar } from "@/components/items";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { buildGrouped, isOrderSettled } from "@/lib/groupedOrders";
import { dataEvents } from "@/lib/dataEvents";

// Virtual list row component
const Row = ({ index, style, data }) => {
  try {
    if (!data || !Array.isArray(data) || !data[index]) {
      return null;
    }
  } catch (e) {
    return null;
  }

  const { group, showDate, isSelected, selectRef, onToggleSelect, setTailoringGroup, setAddonGroup, setShowFormatDialog, listRef, savedScrollPos, onSettle } = data[index];
  if (!group) return null;

  const safeGroup = {
    ref: group?.ref || "",
    name: group?.name || "",
    date: group?.date || "",
    items: Array.isArray(group?.items) ? group.items : [],
    totals: {
      total: group?.totals?.total || 0,
      pending: group?.totals?.pending || 0,
      received: group?.totals?.received || 0,
    }
  };

  const isCancelled = safeGroup.items.every(i => i?.cancelled);
  const orderNos = [...new Set(safeGroup.items.map(i=>i?.order_no).filter(o=>o&&o!=="N/A"))];

  return (
    <div style={style}>
      {showDate && (
        <div className="sticky top-0 z-10">
          <div className="px-5 py-3 bg-muted/50 border-y border-border/50 shadow-sm">
            <div className="flex items-center gap-2">
              <div className="h-2 w-2 rounded-full bg-primary/80" />
              <p className="text-[10px] uppercase tracking-[0.35em] font-black text-primary/80">
                {safeGroup.date || "—"}
              </p>
            </div>
          </div>
        </div>
      )}
      <div
        className={cn(
          "group/row border-b border-border/40 cursor-pointer transition-all duration-200 relative",
          isSelected 
            ? "bg-primary/[0.03] before:absolute before:left-0 before:top-0 before:bottom-0 before:w-1 before:bg-primary shadow-sm" 
            : "hover:bg-muted/30 border-l-4 border-l-transparent"
        )}
        onClick={e => selectRef(safeGroup.ref, e.ctrlKey || e.metaKey || e.shiftKey, group)}
      >
        <div className="flex items-center gap-4 px-5 py-4">
          <div className="min-w-0 flex-1 space-y-1">
              <p className={cn(
              "text-xs font-bold uppercase tracking-wide truncate",
              isCancelled ? "line-through text-muted-foreground/50" : "text-foreground group-hover/row:text-primary transition-colors"
            )}>
              {safeGroup.name}
            </p>
            <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className="font-mono text-[9px] h-4 px-1.5 font-bold text-primary border-primary/20 bg-primary/5">
                {safeGroup.ref}
              </Badge>
              {orderNos.length > 0 && (
                <span
                  className="font-mono text-[9px] font-black text-muted-foreground/40 leading-none"
                  title={orderNos.map(o => `#${o}`).join(", ")}
                >
                  {orderNos.map(o => `#${o}`).join(", ")}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-col items-end gap-1 flex-shrink-0">
              <span className={cn(
              "font-mono text-[11px] font-black tracking-tighter",
              safeGroup.totals.pending > 0 ? "text-warning" : safeGroup.totals.pending < 0 ? "text-destructive" : "text-success"
            )}>
              {safeGroup.totals.pending !== 0 ? `₹${fmt(safeGroup.totals.pending)}` : "SETTLED"}
            </span>
            <span className="text-[9px] font-bold text-muted-foreground/40 uppercase tracking-widest">
              ₹{fmt(safeGroup.totals.total)} TOTAL
            </span>
            {safeGroup.items[0]?.created_at && (
              <span className="text-[8px] font-medium text-muted-foreground/30 uppercase tracking-wider">
                {new Date(safeGroup.items[0].created_at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 opacity-100 transition-all" onClick={e => e.stopPropagation()}>
            <Button
              variant="ghost"
              size="icon"
              className={cn("h-8 w-8", isSelected ? "text-success bg-success/10" : "text-muted-foreground hover:bg-muted/50")}
              onClick={() => onToggleSelect && onToggleSelect(group)}
              aria-label={isSelected ? "Remove from selection" : "Add to selection"}
              title={isSelected ? "Remove from selection" : "Add to selection (accumulates across searches)"}
            >
              {isSelected ? <Check size={14} weight="bold" aria-hidden="true" /> : <Plus size={14} weight="bold" aria-hidden="true" />}
            </Button>
            <Button variant="ghost" size="icon" className="h-8 w-8 text-info hover:bg-info/10" onClick={() => { savedScrollPos.current = listRef.current?.state?.scrollOffset || 0; setTailoringGroup(group); }} aria-label="Open tailoring"><Scissors size={14} weight="bold" aria-hidden="true"/></Button>
            <Button variant="ghost" size="icon" className="h-8 w-8 text-primary hover:bg-primary/10" onClick={() => { savedScrollPos.current = listRef.current?.state?.scrollOffset || 0; setAddonGroup(group); }} aria-label="Open add-ons"><Tag size={14} weight="bold" aria-hidden="true"/></Button>
            <Button variant="ghost" size="icon" className="h-8 w-8 text-muted-foreground hover:bg-muted/50" onClick={() => setShowFormatDialog(safeGroup.ref)} aria-label="View invoice"><Printer size={14} weight="bold" aria-hidden="true"/></Button>
            {onSettle && (
              <Button variant="ghost" size="icon" className="h-8 w-8 text-success hover:bg-success/10" onClick={onSettle} aria-label={safeGroup.totals.pending !== 0 ? "Settle payment" : "Edit settlement"} title={safeGroup.totals.pending !== 0 ? "Settle payment" : "Edit settlement"}><Wallet size={14} weight="bold" aria-hidden="true"/></Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};


// ─── Main page ────────────────────────────────────────────────
export default function ItemsManager() {
  const searchRef = useRef(null);
  const location = useLocation();

  // Data
  const [allItems, setAllItems]     = useState([]);
  const [advances, setAdvances]     = useState([]);
  const [loading, setLoading]       = useState(false);
  const [message, setMessage]       = useState(null);

  // Filters
  const [nameFilter, setNameFilter] = useState("");
  const [debouncedName, setDebouncedName] = useState("");
  const [settleTab, setSettleTab]   = useState("unsettled");
  const [sortDir, setSortDir]       = useState("desc");

  const [searchPage, setSearchPage] = useState(1);
  const [searchTotal, setSearchTotal] = useState(0);
  const [hasMoreSearch, setHasMoreSearch] = useState(false);
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);

  // Full search state
  const [showFilters, setShowFilters]     = useState(false);
  const [searchDateFrom, setSearchDateFrom] = useState("");
  const [searchDateTo, setSearchDateTo]   = useState("");
  const [searchStatus, setSearchStatus]   = useState("All");
  const [searchPayment, setSearchPayment] = useState("All");
  const [searchMinAmt, setSearchMinAmt]   = useState("");
  const [searchMaxAmt, setSearchMaxAmt]   = useState("");
  const [searchCustomer, setSearchCustomer] = useState("All");
  const [customers, setCustomers]         = useState([]);
  const [searchResults, setSearchResults] = useState([]);
  const [searchLoading, setSearchLoading] = useState(false);

  // Panel state
  const [sidebarOpen, setSidebarOpen]   = useState(false);
  const [selectedRefs, setSelectedRefs] = useState(new Set());
  const [selectionCache, setSelectionCache] = useState({}); // ref -> group snapshot, keeps selections alive across searches
  const [detailOpen, setDetailOpen]     = useState(false); // mobile toggle
  const scrollRef = useRef(null); // Ref for scrollable order list container
  const listRef = useRef(null); // Ref for react-window List
  const wasSearchMode = useRef(false); // Tracks search->normal transition to restore full advances
  const savedScrollPos = useRef(0); // Save scroll position before modal opens (using listRef)
  const [listHeight, setListHeight] = useState(600); // Height for virtual list
  const [listWidth, setListWidth] = useState(0); // Width for virtual list (px)

  // Measure container dimensions for virtual list
  useEffect(() => {
    if (!scrollRef.current) return;

    const measure = () => {
      if (scrollRef.current) {
        setListHeight(scrollRef.current.clientHeight);
        setListWidth(scrollRef.current.clientWidth || 0);
      }
    };

    // Initial measurement
    measure();

    // Use ResizeObserver to detect size changes
    const resizeObserver = new ResizeObserver(() => {
      measure();
    });

    resizeObserver.observe(scrollRef.current);

    return () => {
      resizeObserver.disconnect();
    };
  }, []);

  // Close detail pane when no orders are selected
  useEffect(() => {
    if (selectedRefs.size === 0 && detailOpen) {
      setDetailOpen(false);
    }
  }, [selectedRefs, detailOpen]);

  // Overlays
  const [settlementOrders, setSettlementOrders] = useState(null);
  const [invoiceRef, setInvoiceRef]             = useState(null);
  const [invoiceRefs, setInvoiceRefs]           = useState(null);
  const [invoiceFormat, setInvoiceFormat]       = useState("standard");
  const [showFormatDialog, setShowFormatDialog] = useState(null);
  const [tailoringGroup, setTailoringGroup]     = useState(null);
  const [addonGroup, setAddonGroup]             = useState(null);

  const { toast } = useToast();

  // Customers for the filter dropdown
  useEffect(() => {
    getCustomers().then(res => setCustomers(Array.isArray(res.data) ? res.data : [])).catch((err) => {
      toast({ title: "Error", description: err.message || "Failed to load customers", variant: "destructive" });
    });
  }, [toast]);

  // Pre-fill search from URL params (Reports drill-down: /items?name=CustomerName)
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const n = params.get("name");
    if (n) { setNameFilter(n); setDebouncedName(n); }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Debounce search
  useEffect(() => {
    const t = setTimeout(() => setDebouncedName(nameFilter), 400);
    return () => clearTimeout(t);
  }, [nameFilter]);

  // Ctrl+F
  useEffect(() => {
    const h = e => { if ((e.ctrlKey || e.metaKey) && e.key === "f") { e.preventDefault(); searchRef.current?.focus(); } };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);

  // Derived: are any advanced filters active?
  const hasAdvancedFilters = searchDateFrom || searchDateTo || searchStatus !== "All" || searchPayment !== "All" || searchMinAmt || searchMaxAmt || searchCustomer !== "All";
  const isSearchMode = !!(debouncedName || hasAdvancedFilters);

  // Full-search via /search API — fetches all matching items at once (same as main page)
  const runSearch = useCallback(async (page = 1) => {
    if (page === 1) {
      setSearchLoading(true);
      setSearchLoadingMore(false);
    } else {
      setSearchLoadingMore(true);
    }

    // Load all matching entries at once when filtering (limit: 0), same as main page behavior
    const params = { q: debouncedName || "", limit: 0, skip: 0 };
    if (searchCustomer !== "All") params.customer = searchCustomer;
    if (searchDateFrom) params.date_from = searchDateFrom;
    if (searchDateTo) params.date_to = searchDateTo;
    if (searchStatus !== "All") params.status = searchStatus;
    if (searchPayment !== "All") params.payment_status = searchPayment;
    const minAmt = searchMinAmt ? parseFloat(searchMinAmt) : NaN;
    const maxAmt = searchMaxAmt ? parseFloat(searchMaxAmt) : NaN;
    if (!isNaN(minAmt)) params.min_amount = minAmt;
    if (!isNaN(maxAmt)) params.max_amount = maxAmt;

    try {
      const res = await searchItems(params);
      const items = res.data.items || [];
      const total = res.data.total ?? items.length;

      setSearchResults(prev => page === 1 ? items : [...prev, ...items]);
      setSearchPage(page);
      setSearchTotal(total);
      setHasMoreSearch(false); // No pagination when loading all at once

      const uniqueRefs = [...new Set(items.map(i => i.ref).filter(Boolean))];
      if (uniqueRefs.length > 0) {
        const advRes = await getAdvances({ refs: uniqueRefs });
        setAdvances(prev => {
          if (page === 1) {
            // On first page, replace advances with fresh data for current refs only
            const currentRefSet = new Set(uniqueRefs);
            return (advRes.data || []).filter(a => currentRefSet.has(a.ref));
          } else {
            // On pagination, merge advances
            const existingMap = new Map(prev.map(a => [a.id, a]));
            (advRes.data || []).forEach(a => existingMap.set(a.id, a));
            return Array.from(existingMap.values());
          }
        });
      }
    } catch {
      setSearchResults([]);
      setSearchTotal(0);
      setHasMoreSearch(false);
    } finally {
      setSearchLoading(false);
      setSearchLoadingMore(false);
    }
  }, [debouncedName, searchCustomer, searchDateFrom, searchDateTo, searchStatus, searchPayment, searchMinAmt, searchMaxAmt]);

  // Auto-run search when search mode is active
  useEffect(() => {
    if (isSearchMode) {
      wasSearchMode.current = true;
      runSearch(1);
    }
    else {
      setSearchResults([]);
      setSearchPage(1);
      setSearchTotal(0);
      setHasMoreSearch(false);
      setSearchLoading(false);
      setSearchLoadingMore(false);
      // runSearch replaces `advances` with only the searched refs' advances.
      // On returning to the full list, restore advances for ALL refs so
      // advance totals/balances are correct again.
      if (wasSearchMode.current) {
        wasSearchMode.current = false;
        const allRefs = [...new Set(allItems.map(i => i?.ref).filter(Boolean))];
        if (allRefs.length > 0) {
          getAdvances({ refs: allRefs.join(",") })
            .then(res => setAdvances(res.data || []))
            .catch(() => {});
        }
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSearchMode, runSearch, debouncedName, searchCustomer, searchDateFrom, searchDateTo, searchStatus, searchPayment, searchMinAmt, searchMaxAmt]);

  const clearSearch = () => {
    setNameFilter(""); setDebouncedName("");
    setSearchDateFrom(""); setSearchDateTo(""); setSearchStatus("All"); setSearchPayment("All");
    setSearchMinAmt(""); setSearchMaxAmt(""); setSearchCustomer("All");
    setShowFilters(false);
    setSearchResults([]);
    setSearchPage(1);
    setSearchTotal(0);
    setHasMoreSearch(false);
    setSearchLoading(false);
    setSearchLoadingMore(false);
    setSelectedRefs(new Set());
  };

  // Load data (grouped list mode) - load all orders at once
  const loadData = useCallback(async (forceRefresh = false) => {
    const preserveScroll = forceRefresh;
    const currentScrollOffset = listRef.current?.state?.scrollOffset || 0;
    setLoading(true);

    try {
      const params = { limit: 0, summary: true }; // limit=0 fetches all orders

      const itemsRes = await getItems(params);
      const newItems = itemsRes.data.items || [];

      setAllItems(newItems);

      const uniqueRefs = [...new Set(newItems.map(i => i.ref).filter(Boolean))];
      if (uniqueRefs.length > 0) {
        const advRes = await getAdvances({ refs: uniqueRefs });
        setAdvances(advRes.data || []);
      }
    } catch {
      console.error("Failed to load data");
    } finally {
      setLoading(false);
      if (preserveScroll) {
        setTimeout(() => {
          if (listRef.current) listRef.current.scrollTo(currentScrollOffset);
        }, 0);
      }
    }
  }, []);

  useEffect(() => { loadData(); }, [loadData]);

  const grouped = useMemo(() => buildGrouped(allItems, advances), [allItems, advances]);
  const searchGrouped = useMemo(() => buildGrouped(searchResults, advances), [searchResults, advances]);
  const activeGroups = useMemo(() => (isSearchMode ? searchGrouped : grouped), [isSearchMode, grouped, searchGrouped]);

  // Pre-compute settled status per ref so the refs memo doesn't call isOrderSettled N×M times
  const settledMap = useMemo(() => {
    const m = {};
    const merged = { ...(grouped || {}), ...(searchGrouped || {}) };
    Object.values(merged || {}).forEach(g => { if (g?.ref) m[g.ref] = isOrderSettled(g); });
    return m;
  }, [grouped, searchGrouped]); // eslint-disable-line react-hooks/exhaustive-deps

  const refs = useMemo(() => {
    const source = Object.values(activeGroups || {});
    // Tab filter applies in both normal and search mode — filters narrow the
    // result set, tabs still partition it by settlement/awaiting status.
    const filtered = source.filter(g => {
      if (!g || !g.ref) return false;
      if (settleTab === "unsettled") return !settledMap[g.ref];
      if (settleTab === "settled")   return settledMap[g.ref] && g.items.length > 0;
      if (settleTab === "awaiting")  return Array.isArray(g.items) && g.items.some(i => i?.tailoring_status === "Awaiting Order");
      return true;
    });
    // Only apply frontend sorting in non-search mode (main page)
    // In search mode, backend handles sorting (ascending for date filters, descending otherwise)
    if (isSearchMode) return filtered;
    return filtered.sort((a, b) => {
      const cmp = String(a.date || "").localeCompare(String(b.date || ""));
      return sortDir === "desc" ? -cmp : cmp;
    });
  }, [activeGroups, settledMap, isSearchMode, settleTab, sortDir]);

  const selectedGroups = useMemo(
    () => Array.from(selectedRefs).map(ref => activeGroups[ref] || selectionCache[ref]).filter(Boolean),
    [selectedRefs, activeGroups, selectionCache]
  );

  // Keep cached snapshots fresh whenever the underlying data reloads.
  // Prefer `grouped` (complete item set) over `searchGrouped` (may hold only matching items).
  useEffect(() => {
    setSelectionCache(prev => {
      const merged = { ...(searchGrouped || {}), ...(grouped || {}) };
      let changed = false;
      const next = { ...prev };
      Object.keys(prev).forEach(ref => {
        if (merged[ref]) { next[ref] = merged[ref]; changed = true; }
      });
      return changed ? next : prev;
    });
  }, [grouped, searchGrouped]);

  useEffect(() => {
    if (!selectedRefs.size) return;
    const refsKey = Array.from(selectedRefs).sort().join(",");

    getAdvances({ refs: refsKey })
      .then(res => {
        setAdvances(prev => {
          const existingMap = new Map(prev.map(a => [a.id, a]));
          (res.data || []).forEach(a => existingMap.set(a.id, a));
          return Array.from(existingMap.values());
        });
      })
      .catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRefs]);

  // Diagnostic snapshot for ErrorBoundary to aid debugging in production
  useEffect(() => {
    try {
      const mergedAll = { ...(grouped || {}), ...(searchGrouped || {}) };
      window.__DIAG__ = {
        pathname: window.location.pathname,
        mergedKeys: Object.keys(mergedAll || {}).slice(0, 50),
        activeGroupKeys: Object.keys(activeGroups || {}).slice(0, 50),
        allItemsLength: Array.isArray(allItems) ? allItems.length : 0,
        advancesLength: Array.isArray(advances) ? advances.length : 0,
      };
    } catch (e) { /* ignore */ }
  }, [grouped, searchGrouped, activeGroups, allItems, advances]);

  // Select / deselect
  const selectRef = useCallback((ref, multi = false, group = null) => {
    if (group) setSelectionCache(prev => ({ ...prev, [group.ref]: group }));
    setSelectedRefs(prev => {
      if (multi) {
        const next = new Set(prev);
        next.has(ref) ? next.delete(ref) : next.add(ref);
        return next;
      }
      if (prev.size === 1 && prev.has(ref)) return new Set();
      return new Set([ref]);
    });
    setDetailOpen(true);
  }, []);

  // Toggle a ref in/out of the selection set WITHOUT opening the detail pane.
  // Lets users accumulate orders across searches (search -> + -> search -> +).
  const toggleSelectRef = useCallback((group) => {
    const ref = group?.ref;
    if (!ref) return;
    setSelectionCache(prev => ({ ...prev, [ref]: group }));
    setSelectedRefs(prev => {
      const next = new Set(prev);
      next.has(ref) ? next.delete(ref) : next.add(ref);
      return next;
    });
  }, []);

  // Row data for the virtual list — memoized so ~1300 row objects are not
  // rebuilt on every render (selection, filters, pane state changes).
  const itemData = useMemo(() => {
    if (!Array.isArray(refs) || refs.length === 0) return [];
    let lastDate = null;
    return refs.map(group => {
      const showDate = group.date !== lastDate;
      lastDate = group.date;
      return {
        group,
        showDate,
        isSelected: selectedRefs.has(group.ref),
        selectRef,
        onToggleSelect: toggleSelectRef,
        setTailoringGroup,
        setAddonGroup,
        setShowFormatDialog,
        listRef,
        savedScrollPos,
        onSettle: () => setSettlementOrders([{ ref: group.ref, name: group.name || "" }])
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refs, selectedRefs, selectRef, toggleSelectRef]);


  const refreshVisibleOrders = useCallback(async (refs = null) => {
    const targetRefs = refs
      ? Array.from(new Set(refs.filter(Boolean)))
      : Array.from(selectedRefs);

    // Save current scroll position before refresh
    const savedScroll = listRef.current?.state?.scrollOffset || 0;

    invalidateItemsCache();
    invalidateAdvancesCache();

    await loadData(true);
    if (isSearchMode) {
      await runSearch(searchPage);
    }

    if (targetRefs.length > 0) {
      const advRes = await getAdvances({ refs: targetRefs });
      setAdvances(prev => {
        const existingMap = new Map(prev.map(a => [a.id, a]));
        (advRes.data || []).forEach(a => existingMap.set(a.id, a));
        return Array.from(existingMap.values());
      });
    }

    // Restore scroll position after refresh completes
    setTimeout(() => {
      if (listRef.current) listRef.current.scrollTo(savedScroll);
    }, 0);
  }, [isSearchMode, loadData, runSearch, selectedRefs, searchPage]);

  // Auto-refresh whenever any API write completes elsewhere (settlement panel,
  // detail pane, another tab) — keeps the order list and customer filter in
  // sync without a manual refresh press.
  useEffect(() => {
    const handler = () => {
      refreshVisibleOrders();
      getCustomers().then(res => setCustomers(Array.isArray(res.data) ? res.data : [])).catch(() => {});
    };
    dataEvents.addEventListener("data:changed", handler);
    return () => dataEvents.removeEventListener("data:changed", handler);
  }, [refreshVisibleOrders]);

  const handleGroupChanged = async () => {
    // Refresh items data when groups are changed
    await refreshVisibleOrders();
  };

  // Shared order-editing subsystem (edit / cancel / delete) — identical to
  // the Daybook order pane via useOrderEditing + OrderEditModals.
  const editing = useOrderEditing({
    onChanged: ({ refs: changedRefs = [], deletedRefs = [] }) => {
      if (deletedRefs.length > 0) {
        const dead = new Set(deletedRefs);
        setSelectedRefs(prev => { const n = new Set(prev); dead.forEach(r => n.delete(r)); return n; });
        setSelectionCache(prev => { const n = { ...prev }; dead.forEach(r => delete n[r]); return n; });
      }
      refreshVisibleOrders(changedRefs.length > 0 ? changedRefs : null);
    },
    onOpenSettlement: setSettlementOrders,
    getOrderName: (ref) => (activeGroups[ref] || selectionCache[ref] || refs.find(g => g.ref === ref))?.name || "",
  });

// ─── Render ───────────────────────────────────────────────
return (
  <div data-testid="items-manager-page" className="flex absolute inset-0 top-12 md:top-0 overflow-hidden bg-background">

    {/* ── LEFT COLUMN (order list) ── */}
    <div className={cn(
      "flex flex-col min-w-0 overflow-hidden border-r border-border/50",
      detailOpen ? "flex-1" : "flex-1"
    )}>

      {/* ── TOP BAR ── */}
      <ItemsFilterBar
        nameFilter={nameFilter} setNameFilter={setNameFilter}
        settleTab={settleTab} setSettleTab={setSettleTab} setSelectedRefs={setSelectedRefs}
        sortDir={sortDir} setSortDir={setSortDir}
        showFilters={showFilters} setShowFilters={setShowFilters} hasAdvancedFilters={hasAdvancedFilters}
        isSearchMode={isSearchMode} clearSearch={clearSearch}
        message={message}
        searchRef={searchRef}
        searchDateFrom={searchDateFrom} setSearchDateFrom={setSearchDateFrom}
        searchDateTo={searchDateTo} setSearchDateTo={setSearchDateTo}
        searchCustomer={searchCustomer} setSearchCustomer={setSearchCustomer}
        searchStatus={searchStatus} setSearchStatus={setSearchStatus}
        searchPayment={searchPayment} setSearchPayment={setSearchPayment}
        searchMinAmt={searchMinAmt} setSearchMinAmt={setSearchMinAmt}
        searchMaxAmt={searchMaxAmt} setSearchMaxAmt={setSearchMaxAmt}
        customers={customers}
      />

      {/* ── BODY (order list) ── */}
      <div className="flex-1 min-h-0 overflow-hidden bg-muted/10">

        {/* Order list container */}
        <div className={cn(
          "flex flex-col bg-background overflow-hidden h-full w-full min-w-0",
          detailOpen ? "hidden sm:flex" : "flex"
        )}>
          <div className="flex-shrink-0 px-4 py-3 border-b border-border/50 bg-background/50 flex items-center gap-4">
            <div className="flex items-center gap-2">
              <p className="text-[10px] uppercase tracking-[0.2em] font-black text-muted-foreground">
                {isSearchMode ? "Search Results" : "Orders"}
              </p>
              <Badge variant="secondary" className="font-mono text-[10px] h-4.5 px-1.5 font-bold">
                {searchLoading ? "…" : isSearchMode && searchTotal ? `${refs.length}/${searchTotal}` : refs.length}
              </Badge>
            </div>
            
            <div className="hidden lg:flex items-center gap-4 pl-4 border-l border-border/50">
              <div className="flex flex-col">
                <span className="text-[9px] uppercase tracking-wider font-bold text-muted-foreground/60 leading-none mb-1">Total Pending</span>
                <span className="font-mono text-[11px] font-black text-warning">₹{fmt(refs.reduce((s,g)=>s+Math.max(0,g.totals.pending),0))}</span>
              </div>
              <div className="flex flex-col">
                <span className="text-[9px] uppercase tracking-wider font-bold text-muted-foreground/60 leading-none mb-1">Total Value</span>
                <span className="font-mono text-[11px] font-black text-foreground">₹{fmt(refs.reduce((s,g)=>s+g.totals.total,0))}</span>
              </div>
            </div>

            <div className="flex-1"/>
            
            {selectedRefs.size > 0 && (
              <div className="flex items-center gap-2">
                <Button
                  variant="default"
                  size="sm"
                  onClick={() => setSettlementOrders(selectedGroups.map(g => ({ ref: g.ref, name: g.name || "" })))}
                  className="h-7 text-[10px] font-bold uppercase tracking-wider gap-1.5"
                >
                  <Wallet size={12} weight="bold" aria-hidden="true" />
                  Settle {selectedRefs.size}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setShowFormatDialog(Array.from(selectedRefs));
                  }}
                  className="h-7 text-[10px] font-bold uppercase tracking-wider gap-1.5"
                >
                  <Printer size={12} weight="bold" aria-hidden="true" />
                  Combined Invoice
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => { setSelectedRefs(new Set()); setSelectionCache({}); }}
                  className="h-7 text-[10px] font-bold text-primary hover:bg-primary/5 px-2"
                >
                  {selectedRefs.size} selected · clear
                </Button>
              </div>
            )}
            
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                onClick={() => refreshVisibleOrders()}
                className={cn("h-8 w-8 text-muted-foreground hover:text-primary transition-all", loading && "animate-spin")}
                aria-label="Refresh orders"
              >
                <ArrowsClockwise size={16} aria-hidden="true" />
              </Button>
              {refs.length > 0 && (
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => {
                    const source = selectedRefs.size > 0
                      ? refs.filter(g => selectedRefs.has(g.ref))
                      : refs;
                    const lines = source.map(g => {
                      const orderNos = [...new Set(g.items.map(i=>i.order_no).filter(o=>o&&o!=="N/A"))];
                      return `${g.ref} — ${g.name}${orderNos.length ? ` (#${orderNos.join(", #")})` : ""} — ₹${fmt(g.totals.pending)} pending`;
                    });
                    const text = `Orders Summary (${new Date().toLocaleDateString("en-IN")})\n${"─".repeat(40)}\n${lines.join("\n")}`;
                    navigator.clipboard.writeText(text).then(() => toast({ title: "Copied", description: `${source.length} orders copied to clipboard` }));
                  }}
                  className="h-8 w-8 text-muted-foreground hover:text-primary transition-all"
                  aria-label="Copy orders summary"
                >
                  <Copy size={16} aria-hidden="true" />
                </Button>
              )}
            </div>
          </div>

          <div ref={scrollRef} className="flex-1 overflow-hidden custom-scrollbar">
            {loading && refs.length === 0 && (
              <div className="p-4 space-y-3">
                {Array.from({length:8}).map((_,i)=>(
                  <Skeleton key={i} className="h-20 w-full rounded-xl" />
                ))}
              </div>
            )}

            {!loading && refs.length === 0 && (
              <div className="flex flex-col items-center justify-center py-24 px-6 text-center">
                <div className="w-16 h-16 rounded-full bg-muted/20 flex items-center justify-center mb-6">
                  <Package size={32} className="text-muted-foreground/30" aria-hidden="true" />
                </div>
                <h3 className="text-sm font-black uppercase tracking-[0.2em] text-foreground/70 mb-2">
                  {isSearchMode ? (searchLoading ? "Searching..." : "No Matches Found") : "Empty Inventory"}
                </h3>
                <p className="text-[11px] text-muted-foreground/60 font-bold max-w-[240px] leading-relaxed mb-6">
                  {isSearchMode 
                    ? "Try adjusting your filters or search terms to find what you're looking for." 
                    : `No ${settleTab} orders are currently in the system.`}
                </p>
                {(isSearchMode || nameFilter) && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={clearSearch}
                    className="h-9 px-6 font-bold uppercase tracking-widest text-[10px] border-primary/20 text-primary hover:bg-primary/5"
                  >
                    Clear All Filters
                  </Button>
                )}
              </div>
            )}

            {Array.isArray(refs) && refs.length > 0 && itemData.length === refs.length && (() => {
              // Don't attempt to render react-window List until we have valid dimensions
              if (!listWidth || listWidth <= 0 || !listHeight || listHeight <= 0) {
                // Defer render until measurement completes
                return null;
              }

              const getItemKey = (index) => {
                if (!itemData[index]?.group?.ref) {
                  return `fallback-${index}`;
                }
                return itemData[index].group.ref;
              };

              return (
                <FixedSizeList
                  ref={listRef}
                  height={listHeight}
                  itemCount={refs.length}
                  itemSize={120}
                  itemData={itemData}
                  itemKey={getItemKey}
                  width={listWidth}
                >
                  {Row}
                </FixedSizeList>
              );
            })()}
          </div>
        </div>{/* end Order list container */}
      </div>{/* end BODY */}
      </div>{/* end LEFT COLUMN */}

      {/* Detail pane */}
      <div className={cn(
        "bg-background overflow-hidden border-l border-border/50 relative flex-shrink-0",
        detailOpen ? "w-full sm:w-[48%] lg:w-[36%] xl:w-[32%]" : "w-0"
      )}>
        <div className="absolute inset-0 flex flex-col">
          <OrderDetailPane
            selectedGroups={selectedGroups}
            advances={advances}
            {...editing.paneProps}
            onPay={() => setSettlementOrders(selectedGroups.map(g => ({ ref: g.ref, name: g.name })))}
            onClose={() => setDetailOpen(false)}
            onGroupChanged={handleGroupChanged}
          />
        </div>
      </div>

      {/* ════ ORDER EDIT MODALS (shared with Daybook) ════ */}
      <OrderEditModals editing={editing} settlementOpen={!!settlementOrders} />

      {/* ════ INVOICE ════ */}
      {invoiceRef && <InvoiceModal billRef={invoiceRef} format={invoiceFormat} billRefs={invoiceRefs} onClose={() => { setInvoiceRef(null); setInvoiceRefs(null); setInvoiceFormat("standard"); }}/>}

      {/* ════ FORMAT DIALOG ════ */}
      {showFormatDialog && (
        <InvoiceFormatDialog
          open={!!showFormatDialog}
          onClose={() => setShowFormatDialog(null)}
          onSelect={(format) => {
            setInvoiceFormat(format);
            if (Array.isArray(showFormatDialog)) {
              // Combined invoice - multiple refs
              setInvoiceRefs(showFormatDialog);
              setInvoiceRef(showFormatDialog[0]); // Use first ref as primary
            } else {
              // Single invoice
              setInvoiceRefs(null);
              setInvoiceRef(showFormatDialog);
            }
            setShowFormatDialog(null);
          }}
        />
      )}

      {/* ════ SETTLEMENT ════ */}
      {settlementOrders && (
        <SettlementPanel
          orders={settlementOrders}
          onClose={() => setSettlementOrders(null)}
          onSuccess={() => { refreshVisibleOrders(); }}
        />
      )}

      {/* ════ TAILORING OVERLAY ════ */}
      {tailoringGroup && (
        <TailoringOverlay
          group={tailoringGroup}
          onClose={() => {
            setTailoringGroup(null);
            // Restore scroll position after modal closes
            setTimeout(() => {
              if (listRef.current) listRef.current.scrollTo(savedScrollPos.current);
            }, 0);
          }}
          onSuccess={async () => {
            await refreshVisibleOrders([tailoringGroup.ref]);
            // Restore scroll position after data refresh completes
            setTimeout(() => {
              if (listRef.current) listRef.current.scrollTo(savedScrollPos.current);
            }, 100);
          }}
        />
      )}

      {/* ════ ADD-ON OVERLAY ════ */}
      {addonGroup && (
        <AddOnOverlay
          group={addonGroup}
          onClose={() => {
            setAddonGroup(null);
            // Restore scroll position after modal closes
            setTimeout(() => {
              if (listRef.current) listRef.current.scrollTo(savedScrollPos.current);
            }, 0);
          }}
          onSuccess={async () => {
            await refreshVisibleOrders([addonGroup.ref]);
            // Restore scroll position after data refresh completes
            setTimeout(() => {
              if (listRef.current) listRef.current.scrollTo(savedScrollPos.current);
            }, 100);
          }}
        />
      )}
    </div>
  );
}
