import { useState, useEffect, useMemo, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { X, Plus, Trash, PencilSimple } from "@phosphor-icons/react";
import { createGroup, updateGroup, deleteGroup, getGroup, invalidateItemsCache } from "@/api";
import { useToast } from "@/hooks/use-toast";
import { invalidate } from "@/lib/dataEvents";
import { fmt } from "@/lib/fmt";

export default function GroupDialog({ open, onClose, mode = "create", groupId = null, initialItems = [], allItems = [], onSaved }) {
  const [groupName, setGroupName] = useState("");
  const [selectedItemIds, setSelectedItemIds] = useState([]);
  const [loading, setLoading] = useState(false);
  const { toast } = useToast();

  const initialSelectionIds = useMemo(
    () => initialItems.map((i) => i._id || i.id),
    [initialItems]
  );
  const initialSelectionKey = initialSelectionIds.join("|");
  const openInitializedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      openInitializedRef.current = false;
      return;
    }

    if (openInitializedRef.current) {
      return;
    }

    openInitializedRef.current = true;

    if (mode === "edit" && groupId) {
      // Load group details once when the dialog opens in edit mode.
      (async () => {
        try {
          setLoading(true);
          const groupData = await getGroup(groupId);
          setGroupName(groupData.group_name || "");
          setSelectedItemIds(groupData.items.map((i) => i._id || i.id));
        } catch (error) {
          console.error("Failed to load group:", error);
        } finally {
          setLoading(false);
        }
      })();
    } else {
      setGroupName("");
      setSelectedItemIds(initialSelectionIds);
    }
  }, [open, mode, groupId, initialSelectionKey, initialSelectionIds]);

  // loadGroupDetails is now inlined in the useEffect above

  const handleSave = async () => {
    if (!groupName.trim()) {
      toast({
        variant: "destructive",
        title: "Validation Error",
        description: "Group name is required",
      });
      return;
    }
    if (selectedItemIds.length === 0) {
      toast({
        variant: "destructive",
        title: "Validation Error",
        description: "Please select at least one item",
      });
      return;
    }

    try {
      setLoading(true);
      if (mode === "create") {
        await createGroup(selectedItemIds, groupName);
        toast({
          title: "Group created successfully",
          description: `"${groupName}" with ${selectedItemIds.length} article(s)`,
        });
        // Keep the dialog open so multiple groups can be created in one session.
        // Reset the form for the next group and let the parent refresh the list.
        invalidateItemsCache();
        invalidate("items");
        onSaved?.();
        setGroupName("");
        setSelectedItemIds([]);
        return;
      } else if (mode === "edit") {
        await updateGroup(groupId, selectedItemIds, groupName);
        toast({
          title: "Group updated successfully",
          description: `"${groupName}" with ${selectedItemIds.length} article(s)`,
        });
      }
      // Invalidate cache to trigger UI refresh
      invalidateItemsCache();
      invalidate("items");
      onClose();
    } catch (error) {
      console.error("Group save error:", error);
      toast({
        variant: "destructive",
        title: "Failed to save group",
        description: error.response?.data?.detail || error.message || "An unexpected error occurred",
      });
    } finally {
      setLoading(false);
    }
  };

  const handleDelete = async () => {
    if (!confirm("Are you sure you want to delete this group?")) return;
    try {
      setLoading(true);
      await deleteGroup(groupId);
      toast({
        title: "Group deleted",
        description: `"${groupName}" has been removed`,
      });
      // Invalidate cache to trigger UI refresh
      invalidateItemsCache();
      invalidate("items");
      onClose();
    } catch (error) {
      console.error("Group delete error:", error);
      toast({
        variant: "destructive",
        title: "Failed to delete group",
        description: error.response?.data?.detail || error.message || "An unexpected error occurred",
      });
    } finally {
      setLoading(false);
    }
  };

  const toggleItem = (itemId) => {
    setSelectedItemIds(prev =>
      prev.includes(itemId)
        ? prev.filter(id => id !== itemId)
        : [...prev, itemId]
    );
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 bg-black/60 z-[100] flex items-center justify-center p-4" onClick={onClose}>
      <Card className="max-w-2xl w-full shadow-2xl border-border/50 animate-in zoom-in-95 duration-150 max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-4">
          <CardTitle className="text-lg font-black uppercase tracking-[0.2em]">
            {mode === "create" ? "Create Group" : "Edit Group"}
          </CardTitle>
          <Button variant="ghost" size="icon" onClick={onClose} className="rounded-full">
            <X size={20} weight="bold" />
          </Button>
        </CardHeader>
        <CardContent className="space-y-4 flex-1 overflow-y-auto">
          <div>
            <label className="text-sm font-semibold mb-2 block">Group Name *</label>
            <input
              type="text"
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder="e.g., Complete Dress Set 1"
              className="w-full px-3 py-2 border border-border rounded-md focus:outline-none focus:ring-2 focus:ring-primary"
            />
          </div>

          <div>
            <label className="text-sm font-semibold mb-2 block">Select Articles</label>
            <div className="border border-border rounded-md max-h-64 overflow-y-auto">
              {allItems.map((item) => {
                const itemId = item._id || item.id;
                return (
                  <div
                    key={itemId}
                    className="flex items-center justify-between p-3 border-b border-border last:border-b-0 hover:bg-muted/50 cursor-pointer"
                    onClick={() => toggleItem(itemId)}
                  >
                    <div className="flex-1">
                      <div className="font-medium">{item.barcode}</div>
                      <div className="text-xs text-muted-foreground">
                        {item.article_type || "—"} • <span className="font-mono">{item.ref}</span>
                      </div>
                      <div className="text-[11px] text-muted-foreground/80 font-mono mt-0.5">
                        {fmt(Number(item.price || 0))}/m · {item.qty ?? "—"}m
                      </div>
                      {item.group_name && (
                        <div className="text-xs text-primary font-medium mt-0.5">
                          Group: {item.group_name}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="text-sm font-mono">
                        ₹{((item.fabric_amount || 0) + (item.tailoring_amount || 0) + (item.embroidery_amount || 0) + (item.addon_amount || 0)).toFixed(0)}
                      </div>
                      {selectedItemIds.includes(itemId) ? (
                        <div className="w-5 h-5 bg-primary rounded-full flex items-center justify-center">
                          <Plus size={12} weight="bold" className="text-primary-foreground" />
                        </div>
                      ) : (
                        <div className="w-5 h-5 border-2 border-border rounded-full" />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="text-xs text-muted-foreground mt-1">
              {selectedItemIds.length} item(s) selected
            </div>
          </div>

          <div className="flex items-center justify-between pt-4 border-t border-border">
            <div className="flex gap-2">
              {mode === "edit" && (
                <Button
                  variant="destructive"
                  size="sm"
                  onClick={handleDelete}
                  disabled={loading}
                >
                  <Trash size={16} className="mr-1" />
                  Delete Group
                </Button>
              )}
            </div>
            <div className="flex gap-2">
              <Button variant="outline" onClick={onClose} disabled={loading}>
                Cancel
              </Button>
              <Button onClick={handleSave} disabled={loading}>
                {loading ? "Saving..." : mode === "create" ? "Create Group" : "Save Changes"}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
