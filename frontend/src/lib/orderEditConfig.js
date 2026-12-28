import { DatePickerInput } from "@/components/DatePickerInput";
import { cn } from "@/lib/utils";

// ─── Section config ───────────────────────────────────────────
export const SECTIONS = {
  items: {
    label: "Items", description: "Basic item details and fabric payment",
    fields: [
      { key: "date", label: "Date", type: "date" },
      { key: "name", label: "Customer Name", type: "text" },
      { key: "ref", label: "Reference", type: "text" },
      { key: "barcode", label: "Barcode", type: "text" },
      { key: "price", label: "Price", type: "number" },
      { key: "qty", label: "Quantity", type: "number", step: 0.1 },
      { key: "discount", label: "Discount %", type: "number", step: 0.01 },
      { key: "fabric_amount", label: "Fabric Amount", type: "number" },
      { key: "fabric_received", label: "Fabric Received", type: "number" },
      { key: "fabric_pending", label: "Fabric Pending", type: "number" },
      { key: "fabric_pay_date", label: "Fabric Pay Date", type: "date" },
      { key: "fabric_pay_mode", label: "Fabric Pay Mode", type: "text" },
      { key: "tally_fabric", label: "Tally Fabric", type: "checkbox" },
    ],
  },
  tailoring: {
    label: "Tailoring", description: "Tailoring order and labour details",
    fields: [
      { key: "order_no", label: "Order No", type: "text" },
      { key: "article_type", label: "Article Type", type: "select", options: ["N/A","Shirt","Pant","Gurkha Pant","Kurta","Pajama","Blazer","Safari Shirt","Indo","Sherwani","Jacket","W Coat"] },
      { key: "delivery_date", label: "Delivery Date", type: "date" },
      { key: "tailoring_status", label: "Tailoring Status", type: "select", options: ["N/A","Awaiting Order","Pending","Stitched","Delivered"] },
      { key: "tailoring_amount", label: "Tailoring Amount", type: "number" },
      { key: "tailoring_received", label: "Tailoring Received", type: "number" },
      { key: "tailoring_pending", label: "Tailoring Pending", type: "number" },
      { key: "tailoring_pay_date", label: "Tailoring Pay Date", type: "date" },
      { key: "tailoring_pay_mode", label: "Tailoring Pay Mode", type: "text" },
      { key: "labour_amount", label: "Labour Amount", type: "number" },
      { key: "labour_paid", label: "Labour Paid", type: "select", options: ["N/A","Yes"] },
      { key: "labour_pay_date", label: "Labour Pay Date", type: "date" },
      { key: "labour_payment_mode", label: "Labour Payment Mode", type: "select", options: ["N/A","Cash","PhonePe","Google Pay [E]","Google Pay [S]","Bank Transfer"] },
      { key: "tally_tailoring", label: "Tally Tailoring", type: "checkbox" },
    ],
  },
  embroidery: {
    label: "Embroidery", description: "Embroidery and karigar details",
    fields: [
      { key: "embroidery_status", label: "Embroidery Status", type: "select", options: ["N/A","Not Required","Required","In Progress","Finished"] },
      { key: "karigar", label: "Karigar", type: "select", dynamicOptions: "karigars" },
      { key: "embroidery_amount", label: "Embroidery Amount", type: "number" },
      { key: "embroidery_received", label: "Embroidery Received", type: "number" },
      { key: "embroidery_pending", label: "Embroidery Pending", type: "number" },
      { key: "embroidery_pay_date", label: "Embroidery Pay Date", type: "date" },
      { key: "embroidery_pay_mode", label: "Embroidery Pay Mode", type: "text" },
      { key: "emb_labour_amount", label: "Emb. Labour Amount", type: "number" },
      { key: "emb_labour_paid", label: "Emb. Labour Paid", type: "select", options: ["N/A","Yes"] },
      { key: "emb_labour_date", label: "Emb. Labour Date", type: "date" },
      { key: "emb_labour_payment_mode", label: "Emb. Labour Payment Mode", type: "select", options: ["N/A","Cash","PhonePe","Google Pay [E]","Google Pay [S]","Bank Transfer"] },
      { key: "tally_embroidery", label: "Tally Embroidery", type: "checkbox" },
    ],
  },
  addon: {
    label: "Add-on", description: "Additional services and charges",
    fields: [
      { key: "addon_desc", label: "Add-on Description", type: "text" },
      { key: "addon_amount", label: "Add-on Amount", type: "number" },
      { key: "addon_received", label: "Add-on Received", type: "number" },
      { key: "addon_pending", label: "Add-on Pending", type: "number" },
      { key: "addon_pay_date", label: "Add-on Pay Date", type: "date" },
      { key: "addon_pay_mode", label: "Add-on Pay Mode", type: "text" },
      { key: "tally_addon", label: "Tally Add-on", type: "checkbox" },
    ],
  },
  advances: {
    label: "Advances", description: "Advance payments for this reference",
    isAdvanceSection: true,
    fields: [
      { key: "date", label: "Date", type: "date" },
      { key: "name", label: "Customer Name", type: "text" },
      { key: "ref", label: "Reference", type: "text" },
      { key: "amount", label: "Amount", type: "number" },
      { key: "mode", label: "Payment Mode", type: "text" },
      { key: "tally", label: "Tally", type: "checkbox" },
    ],
  },
};

const FC = "w-full h-8 px-2 text-[11px] border border-border/50 rounded-md focus:ring-2 focus:ring-primary/20 focus:border-primary bg-muted/20 transition-all outline-none text-foreground font-medium";

export const renderFieldInput = (field, itemId, value, onChange, settings) => {
  switch (field.type) {
    case "date":
      return <DatePickerInput value={value || ""} onChange={(val) => onChange(itemId, field.key, val)} placeholder={field.label} />;
    case "number":
      return <input type="number" step={field.step || 1} value={value ?? 0}
        onChange={e => onChange(itemId, field.key, parseFloat(e.target.value) || 0)}
        disabled={field.computed}
        className={cn(FC, field.computed && "bg-muted text-muted-foreground cursor-not-allowed opacity-70")}/>;
    case "select":
      const options = field.dynamicOptions && settings ? (settings[field.dynamicOptions] || []) : (field.options || []);
      return <select value={value || ""} onChange={e => onChange(itemId, field.key, e.target.value)} className={FC}>
        {field.dynamicOptions ? (
          <>
            <option value="">Select...</option>
            {options.map(o => <option key={o} value={o}>{o}</option>)}
          </>
        ) : (
          options.map(o => <option key={o} value={o}>{o}</option>)
        )}
      </select>;
    case "checkbox":
      return <input type="checkbox" checked={!!value} onChange={e => onChange(itemId, field.key, e.target.checked)} className="w-4 h-4 rounded border-border/50 text-primary focus:ring-primary/20 accent-primary transition-all"/>;
    default:
      return <input type="text" value={value || ""} onChange={e => onChange(itemId, field.key, e.target.value)} className={FC}/>;
  }
};

export const ITEM_DEFAULTS = {
  price:0, qty:0, discount:0,
  fabric_amount:0, fabric_received:0, fabric_pending:0, fabric_pay_mode:"N/A", fabric_pay_date:"", tally_fabric:false,
  tailoring_amount:0, tailoring_received:0, tailoring_pending:0, tailoring_pay_mode:"N/A", tailoring_pay_date:"",
  tailoring_status:"N/A", article_type:"N/A", order_no:"N/A", delivery_date:"N/A",
  labour_amount:0, labour_paid:"N/A", labour_pay_date:"", labour_payment_mode:"N/A", tally_tailoring:false,
  embroidery_amount:0, embroidery_received:0, embroidery_pending:0, embroidery_pay_mode:"N/A", embroidery_pay_date:"",
  embroidery_status:"N/A", karigar:"N/A", emb_labour_amount:0, emb_labour_paid:"N/A", emb_labour_date:"", emb_labour_payment_mode:"N/A", tally_embroidery:false,
  addon_amount:0, addon_received:0, addon_pending:0, addon_pay_mode:"N/A", addon_pay_date:"", addon_desc:"N/A", tally_addon:false,
};

export const CANCEL_ZERO_PAYLOAD = { ...ITEM_DEFAULTS, cancelled: true };

export const computeFabric = (price, qty, disc) =>
  Math.round((price - price * (disc || 0) / 100) * qty * 100) / 100;
export const computePending = (total, received) => Math.round((total - (received || 0)) * 100) / 100;
