// Groups flat item docs into order groups keyed by ref.
// Single source of truth for the shape OrderDetailPane/SettlementPanel expect:
// { ref, name, date, items: [], totals: { fabric, tailoring, embroidery, addon, advance, total, received, pending } }
export const buildGrouped = (items = [], advList = []) => {
  const g = {};
  const safeItems = Array.isArray(items) ? items : [];
  const safeAdvances = Array.isArray(advList) ? advList : [];

  safeItems.forEach(item => {
    if (!item || !item.ref) return;
    if (!g[item.ref]) g[item.ref] = {
      ref: item.ref, name: item.name, date: item.date, items: [],
      totals: { fabric: 0, tailoring: 0, embroidery: 0, addon: 0, advance: 0, total: 0, received: 0, pending: 0 },
    };
    const gr = g[item.ref];
    gr.items.push(item);
    gr.totals.fabric      += item.fabric_amount || 0;
    gr.totals.tailoring   += item.tailoring_amount || 0;
    gr.totals.embroidery  += item.embroidery_amount || 0;
    gr.totals.addon       += item.addon_amount || 0;
    gr.totals.total       += (item.fabric_amount || 0) + (item.tailoring_amount || 0) + (item.embroidery_amount || 0) + (item.addon_amount || 0);
    gr.totals.received    += (item.fabric_received || 0) + (item.tailoring_received || 0) + (item.embroidery_received || 0) + (item.addon_received || 0);
    if (!String(item.fabric_pay_mode || "").startsWith("Settled"))     gr.totals.pending += item.fabric_pending || 0;
    if (!String(item.tailoring_pay_mode || "").startsWith("Settled"))  gr.totals.pending += item.tailoring_pending || 0;
    if (!String(item.embroidery_pay_mode || "").startsWith("Settled")) gr.totals.pending += item.embroidery_pending || 0;
    if (!String(item.addon_pay_mode || "").startsWith("Settled"))      gr.totals.pending += item.addon_pending || 0;
  });

  safeAdvances.forEach(adv => {
    if (!adv || !adv.ref || !g[adv.ref]) return;
    g[adv.ref].totals.advance += adv.amount || 0;
  });
  return g;
};
