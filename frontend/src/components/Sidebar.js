import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import { useTheme } from "@/components/ThemeProvider";
import { useAuth } from "@/context/AuthContext";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { getDaybookPendingCount, invalidateDaybookPendingCache, getPublicSettings, BACKEND_URL } from "@/api";
import { dataEvents } from "@/lib/dataEvents";
import { NAV_CONFIG } from "@/lib/constants";
import { Badge } from "@/components/ui/badge";
import {
  House, Receipt, Kanban,
  BookOpen, UsersThree,
  Table, ChartBar, Database, Gear, ClipboardText,
  CaretDoubleLeft, CaretDoubleRight, Sun, Moon, SignOut, UserCircle, UsersFour, ClockCounterClockwise, Keyboard
} from "@phosphor-icons/react";

const ICON_MAP = {
  House, Receipt, Kanban, BookOpen, UsersThree, Table, ChartBar, Database, Gear, ClipboardText, UsersFour, ClockCounterClockwise,
};

const NAV_ITEMS = [
  { key: "section-tx", type: "section", label: "Transactions" },
  ...NAV_CONFIG.filter(i => i.key === "dashboard" || i.key === "new-bill" || i.key === "daybook" || i.key === "labour").map(i => ({ ...i, icon: ICON_MAP[i.icon] })),
  { key: "section-mgmt", type: "section", label: "Manage" },
  ...NAV_CONFIG.filter(i => i.key === "items" || i.key === "jobwork" || i.key === "order-status" || i.key === "reports").map(i => ({ ...i, icon: ICON_MAP[i.icon] })),
  { key: "section-admin", type: "section", label: "Admin", adminOnly: true },
  ...NAV_CONFIG.filter(i => i.key === "data" || i.key === "settings" || i.key === "users" || i.key === "audit").map(i => ({ ...i, icon: ICON_MAP[i.icon] })),
];

export default function Sidebar({ open, setOpen }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { theme, toggle } = useTheme();
  const { user, logout } = useAuth();
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [daybookPending, setDaybookPending] = useState(0);
  const [firmLogo, setFirmLogo] = useState(null);
  const [firmLogoDark, setFirmLogoDark] = useState(null);
  const [firmName, setFirmName] = useState("Retail Book");

  useEffect(() => {
    const fetchSettings = () => {
      getPublicSettings().then(s => {
        setFirmLogo(s?.firm_logo || null);
        setFirmLogoDark(s?.firm_logo_dark || null);
        if (s?.firm_name) setFirmName(s.firm_name);
      }).catch(() => {});
    };
    fetchSettings();
    let lastFocus = 0;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocus > 5000) { lastFocus = now; fetchSettings(); }
    };
    const onSettingsUpdated = () => fetchSettings();
    window.addEventListener("focus", onFocus);
    window.addEventListener("settings:updated", onSettingsUpdated);
    return () => { window.removeEventListener("focus", onFocus); window.removeEventListener("settings:updated", onSettingsUpdated); };
  }, []);

  useEffect(() => {
    const fetch = () => {
      invalidateDaybookPendingCache();
      return getDaybookPendingCount().then(r => setDaybookPending(r.data?.count || 0)).catch(() => {});
    };
    fetch();
    const timer = setInterval(fetch, 60000);
    const handler = () => fetch();
    dataEvents.addEventListener("daybook", handler);
    dataEvents.addEventListener("daybook:pending", handler);
    dataEvents.addEventListener("data:changed", handler);
    return () => {
      clearInterval(timer);
      dataEvents.removeEventListener("daybook", handler);
      dataEvents.removeEventListener("daybook:pending", handler);
      dataEvents.removeEventListener("data:changed", handler);
    };
  }, []);

  const filteredNavItems = useMemo(() => NAV_ITEMS.filter(item => {
    if (item.adminOnly && user?.role !== "admin") return false;
    if (item.managerOnly && !["admin","manager"].includes(user?.role)) return false;
    const allowed = user?.allowed_pages ?? [];
    if (allowed.length > 0 && item.path && !allowed.includes(item.path)) return false;
    return true;
  }), [user?.role, user?.allowed_pages]);

  const handleLogout = () => setConfirmLogout(true);
  const logoutTrapRef = useFocusTrap(confirmLogout);

  // Desktop: collapsed = icon-only rail
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem("sidebar_collapsed") === "true"; } catch { return false; }
  });

  const toggleCollapse = () => {
    const next = !collapsed;
    setCollapsed(next);
    try { localStorage.setItem("sidebar_collapsed", String(next)); } catch {}
  };

  // On desktop: auto-collapse sidebar when a modal/edit panel opens
  useEffect(() => {
    const handler = () => {
      if (window.innerWidth >= 1024) setCollapsed(true);
    };
    window.addEventListener("modal:open", handler);
    return () => window.removeEventListener("modal:open", handler);
  }, []);

  // Keyboard navigation for sidebar
  const handleNavKeyDown = useCallback((e, items, currentIndex) => {
    const navItems = items.filter(item => item.type !== "section");
    if (navItems.length === 0) return;
    
    const currentKey = items[currentIndex]?.key;
    const currentNavIndex = navItems.findIndex(item => item.key === currentKey);
    
    if (e.key === "ArrowDown") {
      e.preventDefault();
      const nextIndex = (currentNavIndex + 1) % navItems.length;
      navigate(navItems[nextIndex].path);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prevIndex = (currentNavIndex - 1 + navItems.length) % navItems.length;
      navigate(navItems[prevIndex].path);
    } else if (e.key === "Home") {
      e.preventDefault();
      navigate(navItems[0].path);
    } else if (e.key === "End") {
      e.preventDefault();
      navigate(navItems[navItems.length - 1].path);
    }
  }, [navigate]);

  return (
    <>
      {/* Mobile overlay */}
      {open && (
        <div
          className="fixed inset-0 bg-black/30 z-40 lg:hidden"
          onClick={() => setOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Sidebar */}
      <aside
        data-testid="sidebar"
        className={`
          fixed md:static inset-y-0 left-0 z-40 bg-[var(--surface)] border-r border-[var(--border-subtle)]
          flex flex-col flex-shrink-0
          transition-transform duration-150 md:transition-[width,transform] md:duration-150
          ${open ? 'translate-x-0' : '-translate-x-full md:translate-x-0'}
          ${collapsed ? 'w-[60px]' : 'w-[240px]'}
        `}
        style={{ willChange: 'transform, width' }}
      >
        {/* Logo */}
        <div className={`border-b border-[var(--border-subtle)] flex items-center justify-between ${collapsed ? 'p-3' : 'px-3 py-3'}`}>
          <div className={`flex items-center gap-2.5 min-w-0 flex-1 ${collapsed ? 'justify-center w-full' : ''}`}>
            <div className={`flex-shrink-0 flex items-center justify-center ${collapsed ? 'w-9 h-9' : 'w-10 h-10 sm:w-[52px] sm:h-[52px]'}`} style={{ background: (theme === 'dark' ? firmLogoDark || firmLogo : firmLogo) ? "transparent" : "var(--brand)", borderRadius: "8px" }}>
              {(() => { const src = theme === 'dark' ? (firmLogoDark || firmLogo) : firmLogo; return (typeof src === "string" && src)
                ? <img src={src.startsWith("http") ? src : `${BACKEND_URL}${src}`} alt="logo" className="w-full h-full object-contain" style={{ borderRadius: "8px" }} onError={(e) => { e.target.style.display = 'none'; e.target.nextSibling.style.display = 'flex'; }} />
                : null;
              })()}
              <span className="w-full h-full flex items-center justify-center text-white font-serif font-bold text-xl leading-none" style={{ display: (typeof (theme === 'dark' ? (firmLogoDark || firmLogo) : firmLogo) === "string" && (theme === 'dark' ? (firmLogoDark || firmLogo) : firmLogo)) ? 'none' : 'flex' }}>{firmName.charAt(0).toUpperCase()}</span>
            </div>
            {!collapsed && (
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-[var(--text-primary)] leading-tight line-clamp-2" title={firmName}>{firmName}</p>
                <div className="mt-0.5">
                  <Badge variant="outline" className="h-3.5 px-1 text-[8px] font-black uppercase tracking-widest border-primary/20 bg-primary/5 text-primary">
                    {user?.role || "Staff"}
                  </Badge>
                </div>
              </div>
            )}
          </div>
          {!collapsed && (
            <button onClick={() => setOpen(false)} className="lg:hidden flex-shrink-0 p-1.5 rounded-sm text-[var(--text-secondary)] hover:bg-[var(--bg)]" aria-label="Close sidebar">
              <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 256 256" fill="currentColor"><path d="M205.66,194.34a8,8,0,0,1-11.32,11.32L128,139.31,61.66,205.66a8,8,0,0,1-11.32-11.32L116.69,128,50.34,61.66A8,8,0,0,1,61.66,50.34L128,116.69l66.34-66.35a8,8,0,0,1,11.32,11.32L139.31,128Z"/></svg>
            </button>
          )}
        </div>

        {/* Nav */}
        <div className="relative flex-1 min-h-0">
        <nav 
          role="navigation" 
          aria-label="Main navigation"
          className={`h-full py-3 overflow-y-auto overflow-x-hidden ${collapsed ? 'px-1.5 space-y-1' : 'px-3 space-y-0.5'}`}
        >
          {(() => {
            return filteredNavItems.map((item, idx) => {
            if (item.type === "section") {
              return collapsed ? (
                // Visual divider in collapsed mode instead of text label
                <hr key={item.key} className="my-1 border-[var(--border-subtle)]" />
              ) : (
                <p key={item.key} className="px-3 pt-4 pb-1 text-[9px] uppercase tracking-[.18em] font-semibold text-muted-foreground/60">{item.label}</p>
              );
            }
            const isActive = location.pathname === item.path;
            const Icon = item.icon;
            return (
              <button
                key={item.key}
                data-testid={`nav-${item.key}`}
                aria-label={item.label}
                aria-current={isActive ? "page" : undefined}
                onClick={() => {
                  const ev = new CustomEvent("navigate:request", { cancelable: true, detail: { path: item.path } });
                  window.dispatchEvent(ev);
                  if (!ev.defaultPrevented) { navigate(item.path); setOpen(false); }
                }}
                onKeyDown={(e) => handleNavKeyDown(e, filteredNavItems, idx)}
                className={`group relative w-full flex items-center text-sm rounded-sm transition-colors duration-100 active:scale-[0.97] ${collapsed ? 'justify-center p-2.5' : 'gap-3 px-3 py-2 text-left'} ${isActive ? 'bg-[var(--brand)] text-white font-medium' : 'text-[var(--text-secondary)] hover:bg-[var(--bg)] hover:text-[var(--text-primary)]'}`}
              >
                <Icon size={20} weight={isActive ? "fill" : "regular"} className="flex-shrink-0" />
                {/* Custom tooltip for collapsed mode */}
                {collapsed && (
                  <span className="absolute left-full ml-2 px-2 py-1 bg-[var(--surface)] text-[var(--text-primary)] text-xs rounded border border-[var(--border-subtle)] shadow-md whitespace-nowrap opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity pointer-events-none z-50">
                    {item.label}
                  </span>
                )}
                {!collapsed && <span className="truncate flex-1">{item.label}</span>}
                {!collapsed && item.key === 'daybook' && daybookPending > 0 && (
                  <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full leading-none flex-shrink-0 ${
                    isActive ? 'bg-white text-[var(--brand)]' : 'bg-[var(--brand)] text-white'
                  }`}>{daybookPending > 99 ? '99+' : daybookPending}</span>
                )}
                {collapsed && item.key === 'daybook' && daybookPending > 0 && (
                  <span className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-[var(--brand)] text-white text-[9px] font-bold leading-4 text-center flex-shrink-0">
                    {daybookPending > 99 ? '99+' : daybookPending}
                  </span>
                )}
              </button>
            );
          });
          })()}
        </nav>

          <div className="absolute bottom-0 left-0 right-0 h-10 pointer-events-none bg-gradient-to-t from-[var(--surface)] to-transparent lg:hidden" />
        </div>

        {/* Footer: desktop collapse toggle + theme */}
        <div className={`border-t border-[var(--border-subtle)] ${collapsed ? 'p-2' : 'p-3'}`}>
          <div className={`flex ${collapsed ? 'flex-col' : 'flex-row'} gap-2`}>
            <button
              onClick={toggle}
              className="flex items-center justify-center gap-2 py-2 px-2 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg)] rounded-sm transition-colors"
              aria-label={theme === "light" ? "Switch to dark mode" : "Switch to light mode"}
            >
              {theme === "light" ? <Moon size={16} aria-hidden="true" /> : <Sun size={16} aria-hidden="true" />}
              {!collapsed && <span>{theme === "light" ? "Dark" : "Light"}</span>}
            </button>
            <button
              onClick={toggleCollapse}
              className="flex flex-1 items-center justify-center gap-2 py-2 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg)] rounded-sm transition-colors"
              aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            >
              {collapsed
                ? <CaretDoubleRight size={16} aria-hidden="true" />
                : <><CaretDoubleLeft size={16} aria-hidden="true" /><span>Collapse</span></>
              }
            </button>
          </div>
          {collapsed ? (
            <button
              onClick={() => { navigate("/new-bill"); setOpen(false); }}
              className="w-full flex items-center justify-center mt-2 py-2 bg-[var(--brand)] text-white rounded-sm hover:opacity-90 active:scale-[0.98] transition-all"
              aria-label="New Bill"
            >
              <Receipt size={18} weight="bold" aria-hidden="true" />
            </button>
          ) : (
            <button
              onClick={() => { navigate("/new-bill"); setOpen(false); }}
              className="w-full flex items-center justify-center gap-2 mt-2 py-2 px-3 bg-[var(--brand)] text-white text-xs font-medium rounded-sm hover:opacity-90 active:scale-[0.98] transition-all"
              aria-label="New Bill"
            >
              <Receipt size={14} weight="bold" aria-hidden="true" />
              New Bill
            </button>
          )}
          {/* Keyboard shortcuts hint */}
          {!collapsed && (
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('shortcuts:open'))}
              className="w-full flex items-center justify-center gap-1.5 mt-1 py-1.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg)] rounded-sm transition-colors"
              aria-label="Keyboard shortcuts"
            >
              <Keyboard size={13} aria-hidden="true" />
              <span>Shortcuts</span>
              <kbd className="ml-auto px-1 py-0.5 text-[9px] border border-[var(--border-subtle)] rounded bg-[var(--bg)] font-mono">?</kbd>
            </button>
          )}
          {/* User info + logout */}
          <div className={`mt-2 flex items-center ${collapsed ? 'justify-center' : 'gap-2 px-2'} py-1.5 rounded-sm bg-[var(--bg)]`}>
            <UserCircle size={collapsed ? 20 : 18} className="text-[var(--text-secondary)] flex-shrink-0" aria-hidden="true" />
            {!collapsed && (
              <div className="flex-1 min-w-0">
                <p className="text-xs font-medium text-[var(--text-primary)] truncate">{user?.full_name || user?.username}</p>
                <p className="text-[10px] text-[var(--text-secondary)] uppercase">{user?.role}</p>
              </div>
            )}
            <button
              onClick={handleLogout}
              className="p-1 rounded-sm hover:bg-[var(--surface)] text-[var(--text-secondary)] hover:text-red-500 transition-colors"
              aria-label="Logout"
            >
              <SignOut size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      </aside>

      {/* Logout confirmation dialog */}
      {confirmLogout && (
        <div className="fixed inset-0 bg-black/50 z-[60] flex items-center justify-center p-4">
          <div ref={logoutTrapRef} className="bg-[var(--surface)] border border-[var(--border-subtle)] rounded-sm shadow-xl w-full max-w-xs p-5 space-y-4">
            <div>
              <p className="text-sm font-semibold text-[var(--text-primary)]">Sign out?</p>
              <p className="text-xs text-[var(--text-secondary)] mt-1">You will be returned to the login screen.</p>
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => setConfirmLogout(false)}
                className="flex-1 px-3 py-2 text-sm border border-[var(--border-subtle)] rounded-sm hover:bg-[var(--bg)] transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => { setConfirmLogout(false); logout(); }}
                className="flex-1 px-3 py-2 text-sm bg-red-500 text-white rounded-sm hover:bg-red-600 transition-colors"
              >
                Sign Out
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

