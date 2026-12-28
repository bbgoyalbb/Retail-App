import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { getDaybook, getDaybookDates, tallyEntries, invalidateDaybookPendingCache, invalidateDaybookDatesCache, getItems, getAdvances, invalidateItemsCache, invalidateAdvancesCache } from "@/api";
import { dataEvents } from "@/lib/dataEvents";
import { fmt, todayLocalISO } from "@/lib/fmt";
import { buildGrouped } from "@/lib/groupedOrders";
import OrderDetailPane from "@/components/OrderDetailPane";
import OrderEditModals from "@/components/OrderEditModals";
import { useOrderEditing } from "@/hooks/useOrderEditing";
import SettlementPanel from "@/components/SettlementPanel";
import { 
  Check, Circle, ArrowsClockwise, CaretDown, CurrencyInr,
  CalendarCheck, Receipt, Wallet, Scissors, PaintBrush, 
  Tag, ChartBar, Info, Warning, CaretRight, CircleNotch as Spinner
} from "@phosphor-icons/react";
import { useToast } from "@/hooks/use-toast";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

// Rows mounted per render chunk — keeps huge tallied/archive lists from
// creating tens of thousands of DOM nodes (mobile cards + desktop table).
const RENDER_PAGE = 100;

function SortableHeader({ label, sortKey, currentKey, dir, onSort }) {
  const isActive = currentKey === sortKey;
  return (
    <th 
      className={cn(
        "text-left px-3 py-4 text-[10px] font-black uppercase tracking-[0.2em] cursor-pointer select-none whitespace-nowrap transition-colors",
        isActive ? "text-[var(--brand)]" : "text-muted-foreground hover:text-foreground"
      )} 
      onClick={() => onSort(sortKey)}
    >
      <div className="flex items-center gap-1">
        {label}
        {isActive && (
          <span className="text-[var(--brand)]">
            {dir === "asc" ? "↑" : "↓"}
          </span>
        )}
      </div>
    </th>
  );
}

// Tally indicator component - visual only, for use inside larger hit targets
function TallyIndicator({ isTallied }) {
  return (
    <div className={cn(
      "w-10 h-10 md:w-7 md:h-7 rounded-full flex items-center justify-center flex-shrink-0 transition-colors duration-150",
      isTallied
        ? 'bg-success text-white shadow-lg shadow-success/20'
        : 'bg-muted text-muted-foreground group-hover:bg-primary/10 group-hover:text-primary'
    )}>
      {isTallied ? <Check size={16} weight="bold" aria-hidden="true" /> : <Circle size={16} weight="duotone" aria-hidden="true" />}
    </div>
  );
}

// Category tally button component
function TallyButton({ isTallied, onClick, hasAmount, label, loading }) {
  if (!hasAmount) return <div className="w-10 h-10 md:w-7 md:h-7 flex-shrink-0" />;
  return (
    <button
      onClick={onClick}
      disabled={loading}
      className={cn(
        "min-w-10 min-h-10 md:min-w-0 md:min-h-0 md:w-7 md:h-7 rounded-full flex items-center justify-center transition-colors duration-150",
        isTallied
          ? 'bg-success text-white hover:opacity-90 shadow-md shadow-success/20'
          : 'bg-muted text-muted-foreground hover:bg-primary/10 hover:text-primary'
      , loading && "opacity-50 cursor-not-allowed")}
      aria-label={isTallied ? `Un-tally ${label}` : `Tally ${label}`}
    >
      {loading ? <Spinner size={16} className="animate-spin" aria-hidden="true" /> : (isTallied ? <Check size={16} weight="bold" aria-hidden="true" /> : <Circle size={16} weight="duotone" aria-hidden="true" />)}
    </button>
  );
}

function DaybookTable({ entries, onCategoryTally, loading, dateFilter, refFilter, nameFilter, onRefClick, activeRefs }) {
  const { toast } = useToast();
  const [sortKey, setSortKey] = useState("date");
  const [sortDir, setSortDir] = useState("desc");
  const [viewMode, setViewMode] = useState("pending");
  const [localEntries, setLocalEntries] = useState(entries);
  const [updatingTally, setUpdatingTally] = useState({});

  useEffect(() => { setLocalEntries(entries); }, [entries]);

  const handleSort = (key) => {
    if (sortKey === key) setSortDir(d => d === "asc" ? "desc" : "asc");
    else { setSortKey(key); setSortDir("asc"); }
  };


  // Compact mode label: Cash→C, PhonePe→P, Bank/Transfer→B, etc.
  const modeCode = (mode = "") => {
    const parts = (mode || "").split(/[,/]+/).map(m => m.replace(/^Settled\s*-\s*/i, "").trim()).filter(Boolean);
    const codes = parts.map(m => {
      const upper = m.toUpperCase();
      if (upper.includes("CASH")) return "C";
      if (upper.includes("PHONEPE") || upper.includes("PHONE PE")) return "P";
      if (upper.includes("BANK") || upper.includes("TRANSFER") || upper.includes("NEFT") || upper.includes("IMPS")) return "B";
      if (upper.includes("[E]")) return "E";
      if (upper.includes("[S]")) return "S";
      return m ? m.slice(0, 2).toUpperCase() : "";
    }).filter(Boolean);
    return [...new Set(codes)].join("+");
  };

  const CATS = ["fabric", "tailoring", "embroidery", "addon", "advance"];

  const isFullyTallied = (entry) => {
    const ts = entry.tally_status || {};
    if ((entry.fabric || 0) !== 0 && !ts.fabric) return false;
    if ((entry.tailoring || 0) !== 0 && !ts.tailoring) return false;
    if ((entry.embroidery || 0) !== 0 && !ts.embroidery) return false;
    if ((entry.addon || 0) !== 0 && !ts.addon) return false;
    if ((entry.advance || 0) !== 0 && !ts.advance) return false;
    return true;
  };

  // Which categories have amounts for an entry
  const activeCats = (entry) => CATS.filter(c => (entry[c] || 0) !== 0);

  // All active cats are tallied → row is fully tallied
  const allCatsTallied = (entry) => {
    const ts = entry.tally_status || {};
    return activeCats(entry).every(c => ts[c]);
  };

  const visibleEntries = useMemo(() => localEntries.filter(entry => {
    if (refFilter  !== "All" && entry.ref  !== refFilter)  return false;
    if (nameFilter !== "All" && entry.name !== nameFilter) return false;
    return viewMode === "pending" ? !isFullyTallied(entry) : isFullyTallied(entry);
  }), [localEntries, refFilter, nameFilter, viewMode]);

  const grandTotal = useMemo(() => visibleEntries.reduce((s, e) => s + (e.total || 0), 0), [visibleEntries]);

  const sorted = useMemo(() => {
    const NUMERIC_SORT_KEYS = new Set(["fabric", "tailoring", "embroidery", "addon", "advance", "total"]);
    return [...visibleEntries].sort((a, b) => {
      let va = a[sortKey];
      let vb = b[sortKey];
      if (NUMERIC_SORT_KEYS.has(sortKey)) {
        const na = parseFloat(va) || 0;
        const nb = parseFloat(vb) || 0;
        return sortDir === "asc" ? na - nb : nb - na;
      }
      va = va ?? "";
      vb = vb ?? "";
      if (typeof va === "number" && typeof vb === "number") {
        return sortDir === "asc" ? va - vb : vb - va;
      }
      const cmp = String(va).localeCompare(String(vb));
      return sortDir === "asc" ? cmp : -cmp;
    });
  }, [visibleEntries, sortKey, sortDir]);

  // Windowed rendering state — only the first `renderCount` rows are mounted.
  const [renderCount, setRenderCount] = useState(RENDER_PAGE);
  const sentinelRef = useRef(null);
  const hasMoreRows = visibleEntries.length > renderCount;

  // Reset the window when the visible set changes (view mode / filters / date),
  // but not on tally updates or sorting so scroll position is preserved.
  useEffect(() => { setRenderCount(RENDER_PAGE); }, [viewMode, refFilter, nameFilter, dateFilter]);

  // Auto-load the next chunk when the sentinel scrolls near the viewport.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMoreRows || typeof IntersectionObserver === "undefined") return;
    const obs = new IntersectionObserver((entries) => {
      if (entries.some(e => e.isIntersecting)) setRenderCount(c => c + RENDER_PAGE);
    }, { rootMargin: "800px" });
    obs.observe(el);
    return () => obs.disconnect();
  }, [hasMoreRows, renderCount]);

  // Row-level unique key: date + ref
  const rowKey = (entry) => `${entry.date}__${entry.ref}`;

  /**
   * Handles toggling tally status for a single category (fabric, tailoring, etc.)
   * Performs optimistic update before API call, reverts on error.
   * @param {Object} entry - The daybook entry
   * @param {string} category - Category to tally (fabric, tailoring, embroidery, addon, advance)
   * @param {boolean} isTallied - Current tally state
   * @returns {Promise<void>}
   */
  const handleCategoryTallyClick = async (entry, category, isTallied) => {
    const action = isTallied ? "untally" : "tally";
    const key = `${rowKey(entry)}:${category}`;

    setLocalEntries(prev => prev.map(e =>
      e.date === entry.date && e.ref === entry.ref
        ? { ...e, tally_status: { ...e.tally_status, [category]: !isTallied } }
        : e
    ));
    setUpdatingTally(prev => ({ ...prev, [key]: true }));

    try {
      await onCategoryTally(entry.ref, entry.date, category, action);
    } catch (err) {
      setLocalEntries(prev => prev.map(e =>
        e.date === entry.date && e.ref === entry.ref
          ? { ...e, tally_status: { ...e.tally_status, [category]: isTallied } }
          : e
      ));
      toast({ title: "Tally failed", description: err.message || "Could not update tally.", variant: "destructive" });
    } finally {
      setUpdatingTally(prev => ({ ...prev, [key]: false }));
    }
  };

  /**
   * Toggles tally status for all active categories in an entry at once.
   * Used for swipe gestures on mobile to quickly tally/untally entire rows.
   * @param {Object} entry - The daybook entry
   * @param {boolean} shouldTally - Whether to tally (true) or untally (false)
   * @returns {Promise<void>}
   */
  const handleTallyAll = async (entry, shouldTally) => {
    const cats = activeCats(entry);
    if (cats.length === 0) return;
    const action = shouldTally ? "tally" : "untally";

    // Optimistic update all cats at once
    setLocalEntries(prev => prev.map(e => {
      if (e.date !== entry.date || e.ref !== entry.ref) return e;
      const newTs = { ...e.tally_status };
      cats.forEach(c => { newTs[c] = shouldTally; });
      return { ...e, tally_status: newTs };
    }));

    // Mark all as updating
    setUpdatingTally(prev => {
      const next = { ...prev };
      cats.forEach(c => { next[`${rowKey(entry)}:${c}`] = true; });
      return next;
    });

    try {
      await onCategoryTally(entry.ref, entry.date, "all", action);
    } catch (err) {
      // Revert on failure
      setLocalEntries(prev => prev.map(e => {
        if (e.date !== entry.date || e.ref !== entry.ref) return e;
        const revertTs = { ...e.tally_status };
        cats.forEach(c => { revertTs[c] = !shouldTally; });
        return { ...e, tally_status: revertTs };
      }));
      toast({ title: "Tally failed", description: err.message || "Could not update tally.", variant: "destructive" });
    } finally {
      setUpdatingTally(prev => {
        const next = { ...prev };
        cats.forEach(c => { delete next[`${rowKey(entry)}:${c}`]; });
        return next;
      });
    }
  };

  // Show date dividers only when "All" dates selected and sorted by date
  const showDateDividers = dateFilter === "All" && refFilter === "All" && nameFilter === "All" && sortKey === "date";

  return (
    <Card className="border-none shadow-xl shadow-black/5 overflow-hidden bg-background min-h-[400px]">
      <CardHeader className="px-4 sm:px-6 py-4 border-b border-border/50 bg-background/50 flex flex-row items-center justify-between space-y-0">
        <div className="flex items-center gap-4 min-w-0">
          <div className="flex flex-col min-w-0">
            <CardTitle className="text-sm font-black uppercase tracking-wider text-muted-foreground leading-none mb-1.5 truncate">
              {viewMode === "pending" ? "Awaiting Tally" : "Reconciled Ledger"}
            </CardTitle>
            <div className="flex items-center gap-2 min-w-0">
              <Badge variant="secondary" className="font-mono text-[10px] h-5 px-1.5 font-bold flex-shrink-0">
                {visibleEntries.length} Entries
              </Badge>
              <span className="font-mono text-xs font-black text-primary truncate">₹{fmt(grandTotal)}</span>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1 bg-muted/50 p-1 rounded-xl flex-shrink-0">
          {["pending", "tallied"].map(mode => (
            <Button 
              key={mode} 
              variant={viewMode === mode ? "default" : "ghost"}
              size="sm"
              onClick={() => setViewMode(mode)}
              className={cn(
                "h-8 px-2.5 sm:px-4 text-[10px] font-black uppercase tracking-widest rounded-lg transition-all",
                viewMode === mode ? "shadow-md" : "text-muted-foreground"
              )}
            >
              {mode}
            </Button>
          ))}
        </div>
      </CardHeader>

      <CardContent className="p-0">
        {visibleEntries.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-32 px-6 text-center">
            <div className="w-20 h-20 rounded-full bg-muted/30 flex items-center justify-center mb-6">
              {viewMode === "pending" ? <Check size={40} className="text-success opacity-40" weight="duotone" /> : <Warning size={40} className="text-muted-foreground opacity-40" weight="duotone" />}
            </div>
            <h3 className="text-lg font-black uppercase tracking-[0.2em] text-foreground mb-2">
              {dateFilter !== "All" ? "No Activity Logged" : (viewMode === "pending" ? "Perfect Alignment" : "Archive Empty")}
            </h3>
            <p className="text-sm text-muted-foreground font-medium max-w-[280px] leading-relaxed">
              {dateFilter !== "All" 
                ? `There are no financial transactions recorded for ${dateFilter}.`
                : (viewMode === "pending" ? "All transaction entries have been successfully tallied and reconciled." : "No tallied entries found for the selected filters.")
              }
            </p>
          </div>
        ) : (
          <>
          {/* Mobile card view */}
          <div className="lg:hidden divide-y divide-border/30">
            {(() => {
              const swipeStartX = { current: null };
              return visibleEntries.slice(0, renderCount).map((entry) => {
              const ts = entry.tally_status || {};
              const modes = entry.modes || {};
              const cats = activeCats(entry);
              const allTallied = allCatsTallied(entry);
              const anyUpdating = cats.some(c => updatingTally[`${rowKey(entry)}:${c}`]);
              return (
                <div
                  key={entry.id || entry.ref}
                  className="p-5 space-y-4"
                  onTouchStart={e => { swipeStartX.current = e.touches[0].clientX; }}
                  onTouchEnd={e => {
                    if (swipeStartX.current === null || anyUpdating) return;
                    const dx = e.changedTouches[0].clientX - swipeStartX.current;
                    if (dx > 80) handleTallyAll(entry, true);
                    else if (dx < -80) handleTallyAll(entry, false);
                    swipeStartX.current = null;
                  }}
                >
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex flex-col gap-1.5 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[10px] font-black text-muted-foreground">{entry.date}</span>
                        <button
                          type="button"
                          onClick={(e) => onRefClick && onRefClick(entry, e.ctrlKey || e.metaKey || e.shiftKey)}
                          disabled={!entry.ref}
                          className={cn("transition-all", activeRefs?.has(rowKey(entry)) && "ring-2 ring-primary/50 rounded-md", !entry.ref && "opacity-40 cursor-default")}
                          aria-label={entry.ref ? `View order ${entry.ref}` : "No order reference"}
                        >
                          <Badge variant="outline" className={cn("font-mono text-[10px] h-5 px-1.5 font-bold border-primary/20 bg-primary/5", entry.ref ? "text-primary hover:bg-primary/15 cursor-pointer" : "text-muted-foreground")}>
                            {entry.ref || "—"}
                          </Badge>
                        </button>
                      </div>
                      <span className="text-sm font-black text-foreground truncate uppercase tracking-tight">{entry.name}</span>
                    </div>
                    <span className="font-mono text-base font-black text-foreground tracking-tighter">₹{fmt(entry.total || 0)}</span>
                  </div>

                  <div className="grid grid-cols-1 gap-2">
                    {[
                      { cat: "fabric",     label: "Fabric",    amt: entry.fabric,     icon: Scissors },
                      { cat: "tailoring",  label: "Tailoring", amt: entry.tailoring,  icon: Scissors },
                      { cat: "embroidery", label: "Emb.",      amt: entry.embroidery, icon: PaintBrush },
                      { cat: "addon",      label: "Add-on",    amt: entry.addon,      icon: Tag },
                      { cat: "advance",    label: "Advance",   amt: entry.advance,    icon: Wallet },
                    ].filter(({ amt }) => amt && amt !== 0).map(({ cat, label, amt, icon: Icon }) => {
                      const key = `${rowKey(entry)}:${cat}`;
                      const code = modeCode(modes[cat] || "");
                      const isCatTallied = !!ts[cat];
                      return (
                        <div 
                          key={cat}
                          onClick={() => !updatingTally[key] && handleCategoryTallyClick(entry, cat, isCatTallied)}
                          className={cn(
                            "flex items-center justify-between gap-3 p-3 rounded-xl border border-border/50 transition-all active:scale-[0.98]",
                            isCatTallied ? "bg-success/5 border-success/20" : "bg-muted/30"
                          )}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <div className={cn(
                              "p-2 rounded-lg transition-colors",
                              isCatTallied ? "bg-success/10 text-success" : "bg-background text-muted-foreground"
                            )}>
                              <Icon size={14} weight="duotone" />
                            </div>
                            <div className="flex flex-col">
                              <span className="text-[10px] font-black uppercase tracking-widest text-muted-foreground opacity-60 leading-none mb-1">{label}</span>
                              <div className="flex items-center gap-2">
                                <span className="font-mono text-xs font-black">₹{fmt(amt)}</span>
                                {code && <Badge variant="secondary" className="font-mono text-[8px] h-4 px-1 rounded-sm bg-background border-border/50">{code}</Badge>}
                              </div>
                            </div>
                          </div>
                          {updatingTally[key] ? (
                            <Spinner size={16} className="animate-spin text-primary" />
                          ) : (
                            <TallyIndicator isTallied={isCatTallied} />
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {cats.length > 1 && (
                    <Button
                      variant={allTallied ? "outline" : "default"}
                      size="sm"
                      onClick={() => handleTallyAll(entry, !allTallied)}
                      disabled={anyUpdating}
                      className={cn(
                        "w-full h-10 font-black uppercase tracking-[0.2em] text-[10px] transition-all",
                        allTallied ? "border-success/30 text-success bg-success/5 hover:bg-success/10" : "shadow-md"
                      )}
                    >
                      {anyUpdating ? <Spinner size={14} className="animate-spin mr-2" /> : (allTallied ? <Check size={14} weight="bold" className="mr-2" /> : <Circle size={14} weight="duotone" className="mr-2" />)}
                      {allTallied ? 'Sync Reconciled' : 'Sync All Categories'}
                    </Button>
                  )}
                </div>
              );
            });
            })()}
          </div>

          {/* Desktop table */}
          <div className="hidden lg:block overflow-x-auto custom-scrollbar border-t border-border/50">
            <table className="w-full min-w-[900px]">
              <thead>
                <tr className="bg-muted/30 border-b border-border/50">
                  <SortableHeader label="Execution Date" sortKey="date" currentKey={sortKey} dir={sortDir} onSort={handleSort} />
                  <SortableHeader label="Ref ID"        sortKey="ref"       currentKey={sortKey} dir={sortDir} onSort={handleSort} />
                  <SortableHeader label="Client Identity" sortKey="name"      currentKey={sortKey} dir={sortDir} onSort={handleSort} />
                  <th className="px-2 py-4 text-[10px] font-black uppercase tracking-[0.2em] text-muted-foreground text-right">Fabric</th>
                  <th className="px-2 py-4 text-[10px] font-black uppercase tracking-[0.2em] text-muted-foreground text-right">Tailoring</th>
                  <th className="px-2 py-4 text-[10px] font-black uppercase tracking-[0.2em] text-muted-foreground text-right">Emb.</th>
                  <th className="px-2 py-4 text-[10px] font-black uppercase tracking-[0.2em] text-muted-foreground text-right">Add-on</th>
                  <th className="px-2 py-4 text-[10px] font-black uppercase tracking-[0.2em] text-muted-foreground text-right">Advance</th>
                  <th className="px-3 py-4 text-[10px] font-black uppercase tracking-[0.2em] text-primary text-right cursor-pointer hover:text-primary transition-colors whitespace-nowrap sticky right-0 bg-muted/30 z-20 border-l border-border/50" onClick={() => handleSort("total")}>
                    Total {sortKey === "total" ? (sortDir === "asc" ? "↑" : "↓") : ""}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/30">
                {(() => {
                  const rows = [];
                  let lastDate = null;

                  sorted.slice(0, renderCount).forEach((entry) => {
                    const ts = entry.tally_status || {};
                    const modes = entry.modes || {};

                    // Date divider
                    if (showDateDividers && entry.date !== lastDate) {
                      rows.push(
                        <tr key={`date-label-${entry.date}`} className="bg-muted/50 sticky top-0 z-10 shadow-sm">
                          <td colSpan={9} className="px-4 py-3 border-y border-border/50">
                            <div className="flex items-center gap-2">
                              <div className="h-2 w-2 rounded-full bg-primary/80" />
                              <CalendarCheck size={14} className="text-primary" weight="duotone" />
                              <span className="text-[10px] font-black uppercase tracking-[0.35em] text-primary/80">{entry.date}</span>
                            </div>
                          </td>
                        </tr>
                      );
                      lastDate = entry.date;
                    }

                    // Category cell with inline mode badge
                    const tallyCell = (cat, amount) => {
                      const key = `${rowKey(entry)}:${cat}`;
                      const code = modeCode(modes[cat] || "");
                      if (!amount) return (
                        <td key={cat} className="px-3 py-3 text-right">
                          <span className="font-mono text-xs text-muted-foreground opacity-20">—</span>
                        </td>
                      );
                      return (
                        <td key={cat} className="px-2 py-3">
                          <div className="flex items-center justify-end gap-1 group/cell">
                            <div className="flex flex-col items-end">
                              <span className="font-mono text-xs font-black text-foreground">₹{fmt(amount)}</span>
                              {code && (
                                <Badge variant="outline" className="font-mono text-[8px] h-3.5 px-1 rounded-sm bg-background border-border/50 text-muted-foreground opacity-60">
                                  {code}
                                </Badge>
                              )}
                            </div>
                            <TallyButton
                              isTallied={ts[cat]}
                              onClick={(e) => { e.stopPropagation(); handleCategoryTallyClick(entry, cat, ts[cat]); }}
                              hasAmount={true}
                              label={cat}
                              loading={updatingTally[key]}
                            />
                          </div>
                        </td>
                      );
                    };

                    const allCodes = [...new Set(
                      activeCats(entry).map(c => modeCode(modes[c] || "")).filter(Boolean)
                    )].join("+");

                    const allTallied = allCatsTallied(entry);
                    const anyUpdating = activeCats(entry).some(c => updatingTally[`${rowKey(entry)}:${c}`]);

                    rows.push(
                      <tr key={rowKey(entry)} className={cn("hover:bg-primary/[0.02] transition-colors group", activeRefs?.has(rowKey(entry)) && "bg-primary/[0.05]")}>
                        <td className="px-3 py-4">
                          <span className="font-mono text-[11px] font-black text-muted-foreground/60 whitespace-nowrap">{entry.date || "—"}</span>
                        </td>
                        <td className="px-3 py-4">
                          <button
                            type="button"
                            onClick={(e) => onRefClick && onRefClick(entry, e.ctrlKey || e.metaKey || e.shiftKey)}
                            disabled={!entry.ref}
                            className={cn("transition-all", entry.ref ? "hover:opacity-80" : "opacity-40 cursor-default")}
                            aria-label={entry.ref ? `View order ${entry.ref}` : "No order reference"}
                          >
                            <Badge variant="outline" className={cn("font-mono text-[10px] font-black border-primary/20 bg-primary/5", entry.ref ? "text-primary cursor-pointer" : "text-muted-foreground")}>
                              {entry.ref || "—"}
                            </Badge>
                          </button>
                        </td>
                        <td className="px-3 py-4 max-w-[190px]">
                          <span title={entry.name} className="text-sm font-bold text-foreground group-hover:text-primary transition-colors uppercase tracking-tight block truncate">{entry.name}</span>
                        </td>
                        {tallyCell("fabric",     entry.fabric)}
                        {tallyCell("tailoring",  entry.tailoring)}
                        {tallyCell("embroidery", entry.embroidery)}
                        {tallyCell("addon",      entry.addon)}
                        {tallyCell("advance",    entry.advance)}
                        <td className="px-3 py-4 sticky right-0 z-10 bg-background border-l border-border/30">
                          <div className="flex items-center justify-end gap-2">
                            <div className="flex flex-col items-end">
                              <span className="font-mono text-sm font-black text-primary tracking-tighter">₹{fmt(entry.total)}</span>
                              {allCodes && (
                                <span className="font-mono text-[9px] font-black text-primary/40 leading-none">{allCodes}</span>
                              )}
                            </div>
                            <TallyButton
                              isTallied={allTallied}
                              onClick={(e) => { e.stopPropagation(); handleTallyAll(entry, !allTallied); }}
                              hasAmount={activeCats(entry).length > 0}
                              label="all"
                              loading={anyUpdating}
                            />
                          </div>
                        </td>
                      </tr>
                    );
                  });

                  return rows;
                })()}
              </tbody>
            </table>
          </div>

          {/* Load-more sentinel — auto-loads via IntersectionObserver,
              button is the manual fallback */}
          {hasMoreRows && (
            <div ref={sentinelRef} className="flex flex-col items-center gap-3 py-8">
              <p className="text-[10px] font-black uppercase tracking-[0.25em] text-muted-foreground">
                Showing {renderCount} of {visibleEntries.length} entries
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setRenderCount(c => c + RENDER_PAGE)}
                className="h-9 px-6 text-[10px] font-black uppercase tracking-widest rounded-xl"
              >
                Load more
              </Button>
            </div>
          )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

export default function Daybook() {
  const { toast } = useToast();
  const todayStr = todayLocalISO();
  const [dateFilter, setDateFilter] = useState("All");
  const [refFilter,  setRefFilter]  = useState("All");
  const [nameFilter, setNameFilter] = useState("All");
  const [dates, setDates] = useState([]);
  const [entries, setEntries] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showSummary, setShowSummary] = useState(false);

  // Order detail pane state — same selection model as ItemsManager:
  // paneSelection holds { ref, date, name } entries (ctrl/shift multi-select),
  // paneGroups/paneAdvances are the fetched order groups for the selection.
  const [paneSelection, setPaneSelection] = useState([]);
  const [paneGroups, setPaneGroups] = useState([]);
  const [paneAdvances, setPaneAdvances] = useState([]);
  const [paneLoading, setPaneLoading] = useState(false);
  const [paneError, setPaneError] = useState(false);
  const [settleOrders, setSettleOrders] = useState(null);
  const paneReqId = useRef(0); // guards against out-of-order pane fetches
  const paneSelectionRef = useRef([]); // mirror for stable event handlers
  useEffect(() => { paneSelectionRef.current = paneSelection; }, [paneSelection]);

  const uniqueRefs  = useMemo(() => ["All", ...Array.from(new Set(entries.map(e => e.ref).filter(Boolean))).sort()],  [entries]);
  const uniqueNames = useMemo(() => ["All", ...Array.from(new Set(entries.map(e => e.name).filter(Boolean))).sort()], [entries]);

  const loadData = useCallback(() => {
    setLoading(true);
    getDaybook({ date_filter: dateFilter === "All" ? undefined : dateFilter })
      .then(res => setEntries(res.data.entries || []))
      .catch((err) => {
        console.error("Failed to load daybook", err);
        setEntries([]);
      })
      .finally(() => setLoading(false));
  }, [dateFilter]); // Remove toast dependency

  const loadDates = useCallback(() => {
    getDaybookDates().then(res => setDates(res.data)).catch(() => {});
  }, []);

  const initialLoadDone = useRef(false);
  useEffect(() => {
    getDaybookDates().then(res => {
      setDates(res.data);
      if (res.data && res.data.includes(todayStr)) {
        setDateFilter(todayStr);
      } else {
        // dateFilter stays "All" — trigger first load manually since loadData won't fire
        initialLoadDone.current = true;
        loadData();
      }
    }).catch((err) => {
      toast({ title: "Error", description: err.message || "Failed to load available dates", variant: "destructive" });
      initialLoadDone.current = true;
      loadData();
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const handleCategoryTally = async (ref, date, category, action) => {
    await tallyEntries({ entry_ids: [ref], date, category, action });
    invalidateDaybookPendingCache();
    // The table already applied this change optimistically — only the sidebar
    // pending badge needs a refresh. A full "daybook" reload would flash
    // skeletons and re-render every entry for no visible benefit.
    dataEvents.dispatchEvent(new Event("daybook:pending"));
  };

  // ─── Order detail pane ────────────────────────────────────
  // Same behaviour as ItemsManager: refs are fetched together, grouped by
  // buildGrouped, and handed to OrderDetailPane as selectedGroups.
  const refreshPane = useCallback(async (refs) => {
    const list = Array.isArray(refs) ? [...new Set(refs.filter(Boolean))] : [];
    if (!list.length) {
      setPaneGroups([]);
      setPaneAdvances([]);
      setPaneLoading(false);
      return;
    }
    const reqId = ++paneReqId.current;
    setPaneLoading(true);
    setPaneError(false);
    try {
      const [itemsRes, advRes] = await Promise.all([
        getItems({ refs: list.join(","), limit: 0, summary: true }),
        // Advances are supplementary — don't let their failure block the order view
        getAdvances({ refs: list.join(",") }).catch(() => ({ data: [] })),
      ]);
      if (reqId !== paneReqId.current) return; // a newer request superseded this one
      const items = itemsRes.data?.items || [];
      const advs = Array.isArray(advRes.data) ? advRes.data : [];
      const refSet = new Set(list);
      const grpMap = items.length ? buildGrouped(items, advs) : {};
      const groups = list.map(r => grpMap[r]).filter(Boolean);
      if (!groups.length) {
        setPaneGroups([]);
        setPaneAdvances([]);
        setPaneError("notfound");
      } else {
        setPaneGroups(groups);
        setPaneAdvances(advs.filter(a => refSet.has(a.ref)));
      }
    } catch (err) {
      console.error("Failed to load orders for daybook pane", list, err);
      if (reqId !== paneReqId.current) return;
      setPaneGroups([]);
      setPaneAdvances([]);
      setPaneError("error");
    } finally {
      if (reqId === paneReqId.current) setPaneLoading(false);
    }
  }, []);

  // Fetch whenever the selection changes (open / switch / multi-toggle / close)
  const paneRefs = useMemo(() => paneSelection.map(p => p.ref), [paneSelection]);
  useEffect(() => { refreshPane(paneRefs); }, [paneRefs, refreshPane]); // eslint-disable-line react-hooks/exhaustive-deps

  // Same click model as ItemsManager rows: plain click selects a single ref,
  // ctrl/cmd/shift toggles refs in/out of a multi-selection.
  const openOrder = (entry, multi = false) => {
    if (!entry?.ref) return;
    setPaneSelection(prev => {
      if (multi) {
        const exists = prev.some(p => p.ref === entry.ref);
        if (exists) return prev.filter(p => p.ref !== entry.ref);
        return [...prev, { ref: entry.ref, date: entry.date, name: entry.name || "" }];
      }
      // Clicking the already-selected single ref closes the pane
      if (prev.length === 1 && prev[0].ref === entry.ref) return [];
      return [{ ref: entry.ref, date: entry.date, name: entry.name || "" }];
    });
  };

  const closePane = () => {
    paneReqId.current++; // invalidate any in-flight fetch
    setPaneSelection([]);
    setPaneGroups([]);
    setPaneAdvances([]);
    setPaneError(false);
  };

  const handlePaneSettled = () => {
    invalidateItemsCache();
    invalidateAdvancesCache();
    invalidateDaybookPendingCache();
    dataEvents.dispatchEvent(new Event("daybook")); // reloads entries via existing listener
    if (paneSelectionRef.current.length) refreshPane(paneSelectionRef.current.map(p => p.ref));
  };

  // Shared order-editing subsystem — same edit/cancel/delete behaviour as
  // the ItemsManager pane. Data refresh flows through the data:changed
  // listener above; deleted refs are dropped from the selection here.
  const editing = useOrderEditing({
    onChanged: ({ deletedRefs = [] }) => {
      if (deletedRefs.length > 0) {
        const dead = new Set(deletedRefs);
        setPaneSelection(prev => prev.filter(p => !dead.has(p.ref)));
      }
    },
    onOpenSettlement: (orders) => setSettleOrders(orders),
    getOrderName: (ref) =>
      paneSelection.find(p => p.ref === ref)?.name ||
      paneGroups.find(g => g.ref === ref)?.name || "",
  });

  // Row keys of every selected entry — drives the highlight in DaybookTable
  const activeRowKeys = useMemo(
    () => new Set(paneSelection.map(p => `${p.date}__${p.ref}`)),
    [paneSelection]
  );

  useEffect(() => {
    if (!initialLoadDone.current) { initialLoadDone.current = true; return; }
    loadData();
    // Reload the date list too — new transactions can create entries on
    // dates that weren't in the list when the page mounted.
    const handler = () => {
      loadData();
      loadDates();
      // Keep the open order pane in sync with writes made anywhere
      // (settlements, edits, deletes, another tab).
      if (paneSelectionRef.current.length) {
        refreshPane(paneSelectionRef.current.map(p => p.ref));
      }
    };
    dataEvents.addEventListener("daybook", handler);
    dataEvents.addEventListener("data:changed", handler);
    return () => {
      dataEvents.removeEventListener("daybook", handler);
      dataEvents.removeEventListener("data:changed", handler);
    };
  }, [loadData, loadDates, refreshPane]);

  const summaryStats = useMemo(() => {
    const visible = entries.filter(e => dateFilter === "All" || e.date === dateFilter);
    const total = visible.reduce((s, e) => s + (e.total || 0), 0);
    const byMode = {};
    visible.forEach(e => {
      ["fabric","tailoring","embroidery","addon","advance"].forEach(cat => {
        const amt = e[cat] || 0;
        if (amt !== 0) {
          const raw = e.modes?.[cat] || "Unknown";
          const m = raw.replace(/^Settled\s*-?\s*/i, "").trim() || raw;
          byMode[m] = (byMode[m] || 0) + amt;
        }
      });
    });
    return { total, byMode, count: visible.length };
  }, [entries, dateFilter]);

  return (
    <div data-testid="daybook-page" className="flex absolute inset-0 top-12 md:top-0 overflow-hidden bg-background">
      {/* ── LEFT COLUMN (scrollable daybook content) ── */}
      <div className="flex flex-col min-w-0 flex-1 overflow-hidden border-r border-border/50">
        <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
          <div className="space-y-8 max-w-[1400px] mx-auto w-full p-4 pb-20 md:p-6 lg:p-8">
      {/* Header */}
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h1 className="font-heading text-3xl sm:text-4xl font-black tracking-tight text-primary truncate">Daybook</h1>
          <p className="text-sm sm:text-base text-muted-foreground mt-1 font-medium line-clamp-1">Daily transaction reconciliation and tallying engine</p>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {!loading && summaryStats.count > 0 && (
            <Button
              variant={showSummary ? "default" : "outline"}
              size="sm"
              onClick={() => setShowSummary(s => !s)}
              className="h-9 px-4 rounded-full text-[10px] font-black uppercase tracking-widest gap-2 whitespace-nowrap"
            >
              <CurrencyInr size={14} weight="bold" aria-hidden="true" />
              ₹{fmt(summaryStats.total)}
              <span className="opacity-60">· {summaryStats.count} ops</span>
              <CaretDown size={12} className={cn("transition-transform", showSummary && "rotate-180")} aria-hidden="true" />
            </Button>
          )}
          <Button variant="outline" size="icon" onClick={() => { invalidateDaybookDatesCache(); loadDates(); loadData(); }} disabled={loading} className="rounded-full shadow-sm hover:rotate-180 transition-transform duration-300">
            <ArrowsClockwise size={20} className={loading ? "animate-spin text-primary" : ""} />
          </Button>
        </div>
      </div>

      {/* Date pills - quick horizontal scroll for mobile/tablet */}
      <div className="flex gap-2 overflow-x-auto no-scrollbar pb-2 px-1">
        <Button
          variant={dateFilter === todayStr ? "default" : "outline"}
          size="sm"
          onClick={() => setDateFilter(todayStr)}
          className={cn(
            "flex-shrink-0 h-9 px-6 rounded-full text-[10px] font-black uppercase tracking-widest transition-all",
            dateFilter === todayStr ? "shadow-lg shadow-primary/20" : "bg-card border-border/50 hover:border-primary/50"
          )}
        >
          Today
        </Button>
        {[...dates].sort().reverse().slice(0, 8).map(d => (
          <Button
            key={d}
            variant={dateFilter === d ? "default" : "outline"}
            size="sm"
            onClick={() => setDateFilter(d)}
            className={cn(
              "flex-shrink-0 h-9 px-4 rounded-full text-[10px] font-black uppercase tracking-widest transition-all",
              dateFilter === d ? "shadow-lg shadow-primary/20" : "bg-card border-border/50 hover:border-primary/50"
            )}
          >
            {new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
          </Button>
        ))}
        <Button
          variant={dateFilter === "All" ? "default" : "outline"}
          size="sm"
          onClick={() => setDateFilter("All")}
          className={cn(
            "flex-shrink-0 h-9 px-6 rounded-full text-[10px] font-black uppercase tracking-widest transition-all",
            dateFilter === "All" ? "shadow-lg shadow-primary/20" : "bg-card border-border/50 hover:border-primary/50"
          )}
        >
          Archive
        </Button>
      </div>

      {/* Summary Cards — collapsed behind the header toggle */}
      {showSummary && !loading && summaryStats.count > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <Card className="bg-primary text-primary-foreground border-none shadow-xl shadow-primary/10 overflow-hidden relative">
            <div className="absolute top-0 right-0 p-4 opacity-10">
              <ChartBar size={64} weight="duotone" />
            </div>
            <CardContent className="p-6">
              <p className="text-[10px] uppercase tracking-[0.2em] font-black opacity-60 leading-none mb-2 truncate">Gross Collection</p>
              <p className="font-heading text-3xl font-black tracking-tighter truncate">₹{fmt(summaryStats.total)}</p>
              <div className="mt-4 flex items-center gap-2">
                <Badge variant="secondary" className="bg-white/10 text-white border-none text-[9px] font-black uppercase whitespace-nowrap">
                  {summaryStats.count} Operations
                </Badge>
              </div>
            </CardContent>
          </Card>

          <Card className="md:col-span-3 bg-card border-none shadow-lg shadow-black/5 overflow-hidden">
            <CardContent className="p-0">
              <div className="flex flex-col h-full">
                <div className="px-6 py-3 border-b border-border/50 bg-muted/30">
                  <span className="text-[9px] font-black uppercase tracking-[0.2em] text-muted-foreground">Channel Breakdown</span>
                </div>
                <div className="flex-1 p-6 flex gap-8 items-center overflow-x-auto no-scrollbar">
                  {Object.entries(summaryStats.byMode)
                    .filter(([,v]) => v !== 0)
                    .sort((a,b) => b[1]-a[1])
                    .map(([mode, amt]) => (
                      <div key={mode} className="flex flex-col flex-shrink-0">
                        <span className="text-[10px] uppercase tracking-widest text-muted-foreground font-bold opacity-60 leading-none mb-1">{mode}</span>
                        <span className="font-mono text-base font-black text-foreground tracking-tighter">₹{fmt(amt)}</span>
                      </div>
                    ))
                  }
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Filters Bar */}
      <Card className="bg-card border-none shadow-lg shadow-black/5 overflow-hidden">
        <div className="absolute top-0 left-0 w-1.5 h-full bg-primary" />
        <CardContent className="p-4 flex gap-4 sm:gap-6 items-center overflow-x-auto no-scrollbar">
          <div className="flex items-center gap-3 flex-shrink-0">
            <label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground ml-1">Timeline</label>
            <div className="relative group">
              <select 
                data-testid="daybook-date-filter" 
                value={dateFilter} 
                onChange={e => setDateFilter(e.target.value)} 
                className="h-10 w-[160px] pl-4 pr-10 text-[11px] font-black uppercase tracking-widest bg-background border border-border/50 rounded-xl appearance-none focus:ring-2 focus:ring-primary/20 outline-none transition-all cursor-pointer group-hover:border-primary/50"
              >
                <option value="All">Complete Archive</option>
                <option value={todayStr}>Today ({todayStr})</option>
                {[...dates].sort().reverse().filter(d => d !== todayStr).map(d => <option key={d} value={d}>{d}</option>)}
              </select>
              <CaretDown size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            </div>
          </div>

          <div className="flex items-center gap-3 flex-shrink-0">
            <label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground ml-1">Reference</label>
            <div className="relative group">
              <select 
                value={refFilter} 
                onChange={e => setRefFilter(e.target.value)} 
                className="h-10 w-[160px] pl-4 pr-10 text-[11px] font-black uppercase tracking-widest bg-background border border-border/50 rounded-xl appearance-none focus:ring-2 focus:ring-primary/20 outline-none transition-all cursor-pointer group-hover:border-primary/50"
              >
                {uniqueRefs.map(r => <option key={r} value={r}>{r === "All" ? "Global Filter" : r}</option>)}
              </select>
              <CaretDown size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            </div>
          </div>

          <div className="flex items-center gap-3 flex-shrink-0">
            <label className="text-[10px] font-black uppercase tracking-widest text-muted-foreground ml-1">Stakeholder</label>
            <div className="relative group">
              <select 
                value={nameFilter} 
                onChange={e => setNameFilter(e.target.value)} 
                className="h-10 w-[160px] pl-4 pr-10 text-[11px] font-black uppercase tracking-widest bg-background border border-border/50 rounded-xl appearance-none focus:ring-2 focus:ring-primary/20 outline-none transition-all cursor-pointer group-hover:border-primary/50"
              >
                {uniqueNames.map(n => <option key={n} value={n}>{n === "All" ? "All Customers" : n}</option>)}
              </select>
              <CaretDown size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
            </div>
          </div>

          <div className="sm:ml-auto flex items-center gap-3 p-2 bg-muted/50 rounded-xl flex-shrink-0">
            <Info size={16} className="text-muted-foreground" weight="duotone" />
            <span className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">
              {entries.length} Transaction Records
            </span>
          </div>
        </CardContent>
      </Card>

      {loading ? (
        <div className="space-y-6">
          <Skeleton className="h-20 w-full rounded-xl" />
          <div className="space-y-4">
            {[1,2,3,4,5].map(i => <Skeleton key={i} className="h-16 w-full rounded-xl" />)}
          </div>
        </div>
      ) : (
        <DaybookTable entries={entries} onCategoryTally={handleCategoryTally} loading={loading} dateFilter={dateFilter} refFilter={refFilter} nameFilter={nameFilter} onRefClick={openOrder} activeRefs={activeRowKeys} />
      )}
          </div>
        </div>
      </div>{/* end LEFT COLUMN */}

      {/* ── DETAIL PANE — same full-height column shell as ItemsManager ── */}
      <div className={cn(
        "bg-background overflow-hidden border-l border-border/50 relative flex-shrink-0",
        paneSelection.length > 0 ? "w-full sm:w-[48%] lg:w-[36%] xl:w-[32%]" : "w-0"
      )}>
        <div className="absolute inset-0 flex flex-col">
          {paneSelection.length === 0 ? (
            <OrderDetailPane selectedGroups={[]} advances={[]} onClose={closePane} />
          ) : paneLoading ? (
            <div className="p-5 space-y-4">
              <Skeleton className="h-16 w-full rounded-xl" />
              <Skeleton className="h-40 w-full rounded-xl" />
              <Skeleton className="h-40 w-full rounded-xl" />
            </div>
          ) : paneError ? (
            <div className="flex-1 flex flex-col items-center justify-center p-8 text-center gap-3">
              <Warning size={40} className="text-muted-foreground/30" weight="duotone" />
              <p className="text-xs font-black uppercase tracking-[0.2em] text-muted-foreground">
                {paneError === "notfound" ? "No order items found for this reference" : "Could not load order"}
              </p>
              <Button variant="outline" size="sm" onClick={() => refreshPane(paneRefs)} className="h-8 text-[10px] font-bold uppercase tracking-widest">Retry</Button>
            </div>
          ) : (
            <OrderDetailPane
              selectedGroups={paneGroups}
              advances={paneAdvances}
              {...editing.paneProps}
              onClose={closePane}
              onPay={() => setSettleOrders(paneSelection.map(p => ({
                ref: p.ref,
                name: p.name || paneGroups.find(g => g.ref === p.ref)?.name || "",
              })))}
              onGroupChanged={() => { if (paneSelectionRef.current.length) refreshPane(paneSelectionRef.current.map(p => p.ref)); }}
            />
          )}
        </div>
      </div>

      {/* ════ ORDER EDIT MODALS (shared with ItemsManager) ════ */}
      <OrderEditModals editing={editing} settlementOpen={!!settleOrders} />

      {settleOrders && (
        <SettlementPanel
          orders={settleOrders}
          onClose={() => setSettleOrders(null)}
          onSuccess={handlePaneSettled}
        />
      )}

    </div>
  );
}
