import {
  Trash, X, Plus, Scissors, Tag, Package,
  ArrowsClockwise, Wallet, Info, CaretRight, Check,
} from "@phosphor-icons/react";
import { fmt } from "@/lib/fmt";
import { SECTIONS, renderFieldInput } from "@/lib/orderEditConfig";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

/**
 * All editing modals for the shared order-editing subsystem
 * (useOrderEditing). Render once per page that hosts an OrderDetailPane
 * with editing enabled — gives the pane identical behaviour on
 * ItemsManager and Daybook.
 */
export default function OrderEditModals({ editing, settlementOpen = false }) {
  const e = editing.modal;
  if (!e) return null;

  return (
    <>
      {/* ════ SECTION SELECTOR MODAL ════ */}
      {e.showSectionSelector && (
        <div className="fixed inset-0 bg-black/60 z-[100] flex items-center justify-center p-4">
          <Card className="max-w-2xl w-full shadow-2xl border-border/50 animate-in zoom-in-95 duration-150">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-6 border-b border-border/50">
              <div className="space-y-1">
                <CardTitle className="text-lg font-black uppercase tracking-[0.2em]">Select Section</CardTitle>
                <p className="text-xs text-muted-foreground font-bold uppercase tracking-widest">{e.editMode==="order"?`${e.editItems.length} items selected`:"Single item editing"}</p>
              </div>
              <Button variant="ghost" size="icon" onClick={e.closeSectionSelector} className="h-8 w-8 rounded-full"><X size={18}/></Button>
            </CardHeader>
            <CardContent className="p-6 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {Object.entries(SECTIONS).map(([key, section]) => (
                <button key={key} onClick={() => e.startEdit(key, e.editItems, e.editMode)}
                  className="group relative p-5 border border-border/50 rounded-xl hover:border-primary/50 hover:bg-primary/[0.02] text-left transition-all hover:shadow-lg">
                  <div className="p-2 w-fit rounded-lg bg-muted group-hover:bg-primary/10 group-hover:text-primary transition-colors mb-4">
                    {key === "items" && <Package size={20} weight="duotone" />}
                    {key === "tailoring" && <Scissors size={20} weight="duotone" />}
                    {key === "embroidery" && <Info size={20} weight="duotone" />}
                    {key === "addon" && <Tag size={20} weight="duotone" />}
                    {key === "advances" && <Wallet size={20} weight="duotone" />}
                  </div>
                  <h3 className="font-black text-[11px] uppercase tracking-[0.2em] text-foreground group-hover:text-primary transition-colors">{section.label}</h3>
                  <p className="text-[10px] text-muted-foreground font-bold mt-1.5 leading-relaxed opacity-60">{section.description}</p>
                </button>
              ))}
            </CardContent>
          </Card>
        </div>
      )}

      {/* ════ SECTION EDIT MODAL ════ */}
      {e.selectedSection && e._sf && (
        <div className="fixed inset-0 bg-black/60 z-[110] flex items-center justify-center p-4">
          <Card className="max-w-[96vw] w-full max-h-[94vh] flex flex-col shadow-2xl border-border/50 animate-in zoom-in-95 duration-150 overflow-hidden">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 px-6 py-4 border-b border-border/50 bg-background/80">
              <div className="space-y-1">
                <div className="flex items-center gap-3">
                  <CardTitle className="text-lg font-black uppercase tracking-[0.2em]">{e._sf.label}</CardTitle>
                  <Badge variant="outline" className="text-[10px] h-5 px-2 font-bold uppercase tracking-widest bg-primary/5 text-primary border-primary/20">
                    {e.editMode==="order"?`${e.editItems.length} Articles`:"Single Article"}
                  </Badge>
                </div>
                <p className="text-[10px] text-muted-foreground font-black uppercase tracking-[0.15em] opacity-60">{e._sf.description}</p>
              </div>
              <Button variant="ghost" size="icon" onClick={e.cancelEdit} className="h-9 w-9 rounded-full"><X size={20}/></Button>
            </CardHeader>

            <div className="flex-1 overflow-auto p-6 bg-muted/5">
              {e._isAdv ? (
                <div className="space-y-6">
                  <div className="flex items-center justify-between bg-background p-4 rounded-xl border border-border/50 shadow-sm">
                    <div className="flex items-center gap-3">
                      <div className="p-2 rounded-lg bg-info/10 text-info">
                        <Wallet size={18} weight="duotone" />
                      </div>
                      <div className="flex flex-col">
                        <span className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/60">Reference</span>
                        <span className="font-mono text-sm font-black text-primary">{e.editItems[0]?.ref}</span>
                      </div>
                    </div>
                    <Button onClick={e.addNewAdvance} className="h-9 gap-2 font-bold uppercase tracking-widest text-[10px] bg-success hover:bg-success/90">
                      <Plus size={14} weight="bold"/> Add Advance
                    </Button>
                  </div>

                  <div className="space-y-4">
                    {Object.keys(e.advanceData).length > 0 && (
                      <div className="space-y-3">
                        <p className="text-[10px] font-black uppercase tracking-[0.2em] text-muted-foreground/60 px-2">Existing Advances</p>
                        <div className="overflow-hidden border border-border/50 rounded-xl bg-background shadow-sm">
                          <table className="w-full text-xs">
                            <thead className="bg-muted/30"><tr>
                              {e._sf.fields.map(f => <th key={f.key} className="px-4 py-3 text-left text-[10px] font-black uppercase tracking-widest text-muted-foreground border-b border-border/50">{f.label}</th>)}
                              <th className="px-4 py-3 w-14 border-b border-border/50"></th>
                            </tr></thead>
                            <tbody className="divide-y divide-border/50">
                              {Object.entries(e.advanceData).map(([id, adv]) => (
                                <tr key={id} className="hover:bg-muted/20 transition-colors">
                                  {e._sf.fields.map(f => <td key={f.key} className="px-3 py-2.5">{renderFieldInput(f, id, adv[f.key], e.handleAdvChange, e.settings)}</td>)}
                                  <td className="px-3 py-2.5 text-center">
                                    <Button variant="ghost" size="icon" onClick={() => e.markAdvDelete(id)} className="h-8 w-8 text-destructive hover:bg-destructive/10"><Trash size={14}/></Button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}

                    {e.newAdvances.length > 0 && (
                      <div className="space-y-3">
                        <p className="text-[10px] font-black uppercase tracking-[0.2em] text-success/70 px-2">New Entries</p>
                        <div className="overflow-hidden border border-success/30 rounded-xl bg-success/[0.02] shadow-sm">
                          <table className="w-full text-xs">
                            <tbody className="divide-y divide-success/20">
                              {e.newAdvances.map((adv, idx) => (
                                <tr key={adv.id} className="hover:bg-success/[0.05] transition-colors">
                                  {e._sf.fields.map(f => <td key={f.key} className="px-3 py-2.5">{renderFieldInput(f, idx, adv[f.key], e.handleNewAdvChange, e.settings)}</td>)}
                                  <td className="px-3 py-2.5 text-center">
                                    <Button variant="ghost" size="icon" onClick={() => e.removeNewAdvance(idx)} className="h-8 w-8 text-destructive hover:bg-destructive/10"><X size={14}/></Button>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}

                    {e.deletedAdvances.length > 0 && (
                      <Badge variant="destructive" className="w-full py-2.5 justify-center rounded-lg gap-2 font-bold uppercase tracking-widest text-[10px]">
                        <Info size={14} weight="bold"/> {e.deletedAdvances.length} advance(s) will be removed
                      </Badge>
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-6">
                  {e._sf?.label === "Items" && e.editMode === "order" && (
                    <div className="flex items-center justify-between bg-background p-4 rounded-xl border border-border/50 shadow-sm">
                      <div className="flex flex-col">
                        <span className="text-[10px] font-black uppercase tracking-widest text-muted-foreground/60">Reference</span>
                        <span className="font-mono text-sm font-black text-primary">{e.editItems[0]?.ref}</span>
                      </div>
                      <Button onClick={e.addNewItem} className="h-9 gap-2 font-bold uppercase tracking-widest text-[10px] bg-success hover:bg-success/90">
                        <Plus size={14} weight="bold"/> Add New Article
                      </Button>
                    </div>
                  )}

                  <div className="overflow-hidden border border-border/50 rounded-xl bg-background shadow-xl">
                    <div className="overflow-x-auto custom-scrollbar">
                      <table className="w-full text-xs min-w-[800px]">
                        <thead className="bg-muted/50 sticky top-0 z-20"><tr>
                          <th className="px-4 py-3.5 text-left text-[10px] font-black uppercase tracking-widest text-muted-foreground border-b border-border/50 w-20">Article</th>
                          {e._sf.fields.map(f => (
                            <th key={f.key} className="px-4 py-3.5 text-left text-[10px] font-black uppercase tracking-widest text-muted-foreground border-b border-border/50 min-w-[120px]">
                              <div className="flex items-center gap-1.5">
                                {f.label}
                                {f.computed && <Info size={12} className="text-info opacity-70" />}
                              </div>
                            </th>
                          ))}
                        </tr></thead>
                        <tbody className="divide-y divide-border/50">
                          {e.editItems.map((item, idx) => (
                            <tr key={item.id} className="hover:bg-muted/20 transition-colors">
                              <td className="px-4 py-3 align-top bg-muted/5">
                                <div className="flex flex-col gap-1">
                                  <span className="font-mono text-[11px] font-black text-primary">#{idx+1}</span>
                                  <span className="text-[9px] font-black text-muted-foreground opacity-60 uppercase tracking-tighter truncate max-w-[60px]">{item.barcode}</span>
                                </div>
                              </td>
                              {e._sf.fields.map(f => (
                                <td key={f.key} className="px-3 py-3 align-top">
                                  {renderFieldInput(f, item.id, e.editData[item.id]?.[f.key], e.handleFieldChange, e.settings)}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}
            </div>

            <CardContent className="px-6 py-4 border-t border-border/50 flex justify-between items-center bg-background/80">
              <Button variant="outline" onClick={e.openSectionSelector} className="h-10 gap-2 font-black uppercase tracking-widest text-[10px]">
                <CaretRight size={14} className="rotate-180" /> Change Section
              </Button>
              <div className="flex gap-3">
                <Button variant="ghost" onClick={e.cancelEdit} className="h-10 font-black uppercase tracking-widest text-[10px]">Cancel</Button>
                <Button onClick={e.saveEdits} disabled={e.saving} className="h-10 px-8 gap-2 font-black uppercase tracking-widest text-[10px] shadow-lg shadow-primary/20">
                  {e.saving ? (
                    <>Saving Changes <ArrowsClockwise size={14} className="animate-spin" /></>
                  ) : (
                    <><Check size={16} weight="bold"/> Commit Updates</>
                  )}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* ════ DELETE CONFIRM ════ */}
      {e.delConfirm && (
        <div className="fixed inset-0 bg-black/60 z-[200] flex items-center justify-center p-4">
          <Card className="max-w-sm w-full shadow-2xl border-destructive/20 animate-in zoom-in-95 duration-150">
            <CardHeader className="text-center pb-2">
              <div className="w-12 h-12 rounded-full bg-destructive/10 text-destructive flex items-center justify-center mx-auto mb-4">
                <Trash size={24} weight="bold" />
              </div>
              <CardTitle className="text-lg font-black uppercase tracking-widest text-destructive">Delete Confirmation</CardTitle>
            </CardHeader>
            <CardContent className="text-center space-y-4">
              <p className="text-xs text-muted-foreground font-bold leading-relaxed px-4">
                {e.delMode==="order"
                  ? <>Order <span className="font-mono font-black text-foreground">{e.delConfirm.ref}</span> and all its {e.delConfirm.items?.length||0} articles will be permanently removed.</>
                  : <>Article <span className="font-mono font-black text-foreground">{e.delConfirm.barcode}</span> will be permanently deleted from the system.</>}
              </p>
              {e.delAdvances?.length > 0 && (
                <div className="text-left border border-warning/30 rounded-md p-3 bg-warning/5 space-y-2">
                  <p className="text-[10px] font-black uppercase tracking-widest text-warning">Linked advance entries found</p>
                  {e.delAdvances.map(a => (
                    <label key={a.id} className="flex items-center gap-2 text-[11px] cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={e.delAdvSel.has(a.id)}
                        onChange={() => e.toggleDelAdvance(a.id)}
                        className="accent-warning"
                      />
                      <span className="font-mono text-muted-foreground w-16 flex-shrink-0">{a.date}</span>
                      <span className="flex-1 truncate font-bold text-foreground">{a.name || a.ref}</span>
                      <span className={a.amount < 0 ? "text-destructive font-black" : "text-foreground font-black"}>₹{Number(a.amount).toFixed(2)}</span>
                      <span className="text-muted-foreground text-[9px] uppercase">{a.mode}</span>
                    </label>
                  ))}
                  <p className="text-[9px] text-muted-foreground">Uncheck entries to keep them after deletion.</p>
                </div>
              )}
              <div className="flex flex-col gap-2 pt-2">
                <Button variant="destructive" onClick={e.handleDelete} className="w-full font-black uppercase tracking-widest text-[10px] h-11">
                  {e.delAdvances?.length > 0 ? "Delete & Remove Selected" : "Confirm Deletion"}
                </Button>
                <Button variant="ghost" onClick={e.closeDeleteConfirm || (() => e.setDelConfirm(null))} className="w-full font-black uppercase tracking-widest text-[10px] h-11">Keep It</Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* ════ CANCEL CONFIRM ════ */}
      {e.cancelConfirm && (
        <div className="fixed inset-0 bg-black/60 z-[200] flex items-center justify-center p-4">
          <Card className="max-w-sm w-full shadow-2xl border-warning/20 animate-in zoom-in-95 duration-150">
            <CardHeader className="text-center pb-2">
              <div className="w-12 h-12 rounded-full bg-warning/10 text-warning flex items-center justify-center mx-auto mb-4">
                <X size={24} weight="bold" />
              </div>
              <CardTitle className="text-lg font-black uppercase tracking-widest text-warning">Cancel Order?</CardTitle>
            </CardHeader>
            <CardContent className="text-center space-y-4">
              <p className="text-xs text-muted-foreground font-bold leading-relaxed px-4">
                Order <span className="font-mono font-black text-foreground">{e.cancelConfirm.ref}</span> will be marked as cancelled. All amounts will be zeroed out.
              </p>
              <div className="flex flex-col gap-2 pt-2">
                <Button onClick={() => e.handleCancelOrder(e.cancelConfirm)} className="w-full bg-warning hover:bg-warning/90 font-black uppercase tracking-widest text-[10px] h-11">Yes, Cancel Order</Button>
                <Button variant="ghost" onClick={() => e.setCancelConfirm(null)} className="w-full font-black uppercase tracking-widest text-[10px] h-11">No, Go Back</Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* ════ MISMATCH PROMPT ════ */}
      {e.mismatchPrompt && (
        <div className="fixed inset-0 bg-black/70 z-[300] flex items-center justify-center p-4">
          <Card className="max-w-lg w-full shadow-2xl border-destructive/30 overflow-hidden animate-in zoom-in-95 duration-150">
            <div className="p-5 bg-destructive/10 flex items-center gap-4 border-b border-destructive/20">
              <div className="w-10 h-10 rounded-full bg-destructive text-destructive-foreground flex items-center justify-center flex-shrink-0">
                <Info size={20} weight="bold" />
              </div>
              <div>
                <h3 className="font-black uppercase tracking-[0.2em] text-destructive text-sm">Amount Mismatch Detected</h3>
                <p className="text-[10px] font-bold text-destructive/70 uppercase tracking-widest mt-0.5">Amounts reduced below received values</p>
              </div>
            </div>
            <div className="p-0 max-h-[50vh] overflow-y-auto custom-scrollbar">
              <table className="w-full text-[11px]">
                <thead className="bg-muted/50 sticky top-0"><tr>
                  <th className="px-4 py-3 text-left font-black uppercase tracking-widest text-muted-foreground/60">Ref</th>
                  <th className="px-4 py-3 text-left font-black uppercase tracking-widest text-muted-foreground/60">Type</th>
                  <th className="px-4 py-3 text-right font-black uppercase tracking-widest text-muted-foreground/60">New</th>
                  <th className="px-4 py-3 text-right font-black uppercase tracking-widest text-muted-foreground/60">Rcvd</th>
                  <th className="px-4 py-3 text-right font-black uppercase tracking-widest text-destructive">Overage</th>
                </tr></thead>
                <tbody className="divide-y divide-border/50">
                  {e.mismatchPrompt.mismatches.map((m, i) => (
                    <tr key={i} className="hover:bg-muted/20">
                      <td className="px-4 py-3 font-mono font-black text-primary">{m.ref}</td>
                      <td className="px-4 py-3 font-bold uppercase text-muted-foreground">{m.type}</td>
                      <td className="px-4 py-3 text-right font-mono font-black">₹{fmt(m.newAmount)}</td>
                      <td className="px-4 py-3 text-right font-mono font-black text-success">₹{fmt(m.received)}</td>
                      <td className="px-4 py-3 text-right font-mono font-black text-destructive">₹{fmt(m.overage)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="p-4 bg-muted/30 border-t border-border/50 flex justify-between items-center">
              <Button variant="ghost" onClick={() => e.setMismatchPrompt(null)} className="font-black uppercase tracking-widest text-[10px]">Fix Later</Button>
              <Button onClick={() => {
                const orders = e.mismatchPrompt.refs.map(r => ({ ref: r, name: e.getOrderName ? e.getOrderName(r) : "" }));
                e.setMismatchPrompt(null);
                e.openSettlement?.(orders);
              }} className="gap-2 font-black uppercase tracking-widest text-[10px] px-6">
                Settle Imbalance <CaretRight size={14} weight="bold" />
              </Button>
            </div>
          </Card>
        </div>
      )}

      {/* ════ RE-SETTLE PROMPT ════ */}
      {e.reSettlePrompt && !settlementOpen && (
        <div className="fixed inset-0 bg-black/60 z-[300] flex items-center justify-center p-4">
          <Card className="max-w-md w-full shadow-2xl border-warning/30 animate-in zoom-in-95 duration-150">
            <CardHeader className="pb-4">
              <CardTitle className="text-lg font-black uppercase tracking-[0.2em] text-warning">Settlement Required</CardTitle>
              <p className="text-[10px] text-muted-foreground font-bold uppercase tracking-widest">Amounts changed for previously settled articles</p>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                {e.reSettlePrompt.sections.map((s, i) => (
                  <div key={i} className="flex items-center justify-between p-3 bg-muted/30 rounded-lg border border-border/50">
                    <span className="text-[10px] font-black uppercase tracking-widest">{s.label}</span>
                    <div className="flex items-center gap-3 font-mono text-xs">
                      <span className="text-muted-foreground/50 line-through">₹{fmt(s.oldAmt)}</span>
                      <span className="text-primary font-black">₹{fmt(s.newAmt)}</span>
                    </div>
                  </div>
                ))}
              </div>
              <div className="flex gap-3 pt-2">
                <Button variant="ghost" onClick={() => (e.dismissReSettle ? e.dismissReSettle() : e.setReSettlePrompt(null))} className="flex-1 font-black uppercase tracking-widest text-[10px]">Ignore</Button>
                <Button onClick={() => {
                  e.openSettlement?.([{ref:e.reSettlePrompt.ref, name:e.reSettlePrompt.customer}]);
                  (e.dismissReSettle ? e.dismissReSettle() : e.setReSettlePrompt(null));
                }} className="flex-1 font-black uppercase tracking-widest text-[10px] gap-2 shadow-lg shadow-primary/20">
                  Update Settlement <CaretRight size={14} weight="bold" />
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* ════ GROUP RENAME PROMPT ════ */}
      {e.grpRenamePrompt && (
        <div className="fixed inset-0 bg-black/60 z-[300] flex items-center justify-center p-4">
          <Card className="max-w-md w-full shadow-2xl border-warning/30 animate-in zoom-in-95 duration-150">
            <CardHeader className="pb-4">
              <CardTitle className="text-lg font-black uppercase tracking-[0.2em] text-warning">Group Name Mismatch</CardTitle>
              <p className="text-[10px] text-muted-foreground font-bold uppercase tracking-widest">Article renamed inside a grouped order</p>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="p-3 bg-muted/30 rounded-lg border border-border/50 space-y-1">
                <div className="text-[10px] font-black uppercase tracking-widest">{e.grpRenamePrompt.group_name || "Group"}</div>
                <div className="flex items-center gap-2 font-mono text-xs">
                  <span className="text-muted-foreground/50 line-through">{e.grpRenamePrompt.old_name}</span>
                  <span className="text-primary font-black">→ {e.grpRenamePrompt.new_name}</span>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">Other articles in this group still show the old customer name.</p>
              <div className="flex gap-3 pt-2">
                <Button variant="ghost" onClick={() => e.dismissGrpRename?.()} className="flex-1 font-black uppercase tracking-widest text-[10px]">Keep Only This</Button>
                <Button onClick={() => e.applyGroupRename?.(e.grpRenamePrompt)} className="flex-1 font-black uppercase tracking-widest text-[10px] gap-2 shadow-lg shadow-primary/20">
                  Rename All Members <CaretRight size={14} weight="bold" />
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}
    </>
  );
}
