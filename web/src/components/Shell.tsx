import {
  Activity,
  KeyRound,
  LogOut,
  Menu,
  MessageSquareCode,
  ScrollText,
  Server,
  Terminal,
  X,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';

export type NavRoute = 'overview' | 'keys' | 'providers' | 'cli-accounts' | 'logs' | 'playground';

interface NavItem {
  id: NavRoute;
  label: string;
  path: string;
  icon: typeof Activity;
}

const NAV_ITEMS: readonly NavItem[] = [
  { id: 'overview', label: 'Overview', path: '/ui/', icon: Activity },
  { id: 'keys', label: 'Virtual keys', path: '/ui/keys', icon: KeyRound },
  { id: 'providers', label: 'Providers', path: '/ui/providers', icon: Server },
  { id: 'cli-accounts', label: 'CLI Accounts', path: '/ui/cli-accounts', icon: Terminal },
  { id: 'logs', label: 'Request logs', path: '/ui/logs', icon: ScrollText },
  { id: 'playground', label: 'Playground', path: '/ui/playground', icon: MessageSquareCode },
];

export interface ShellProps {
  currentRoute: NavRoute;
  onNavigate: (route: NavRoute) => void;
  onLogout: () => void;
  authMode: 'cookie' | 'bearer';
  children: ReactNode;
}

interface SidebarContentProps {
  currentRoute: NavRoute;
  onNavigate: (route: NavRoute) => void;
  onLogout: () => void;
  authMode: 'cookie' | 'bearer';
}

function SidebarContent({ currentRoute, onNavigate, onLogout, authMode }: SidebarContentProps) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-14 items-center gap-2.5 border-b border-[#e2e6ee] px-4">
        <img
          src="/ui/app-icon.jpg"
          alt="AI Gateway"
          className="h-8 w-8 shrink-0 rounded-xl object-cover shadow-xs ring-1 ring-[#111827]/10"
        />
        <div className="min-w-0">
          <div className="truncate text-sm font-semibold leading-tight text-[#111827]">
            AI Gateway
          </div>
          <div className="truncate text-[11px] leading-tight text-[#6b7280]">
            Control plane v1.5
          </div>
        </div>
      </div>

      <nav className="flex-1 space-y-0.5 px-2.5 py-3" aria-label="Primary navigation">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = item.id === currentRoute;
          return (
            <a
              key={item.id}
              href={item.path}
              onClick={(event) => {
                if (
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                ) {
                  return;
                }
                event.preventDefault();
                onNavigate(item.id);
              }}
              aria-current={active ? 'page' : undefined}
              className={`relative flex items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors ${
                active
                  ? 'bg-white text-[#1d4ed8] shadow-xs ring-1 ring-[#e2e6ee]'
                  : 'text-[#4b5563] hover:bg-white/70 hover:text-[#111827]'
              }`}
            >
              {active ? (
                <span
                  aria-hidden="true"
                  className="absolute inset-y-1.5 left-0 w-[3px] rounded-r bg-[#1d4ed8]"
                />
              ) : null}
              <Icon
                className={`h-4 w-4 shrink-0 ${active ? 'text-[#1d4ed8]' : 'text-[#6b7280]'}`}
              />
              <span>{item.label}</span>
            </a>
          );
        })}
      </nav>

      <div className="border-t border-[#e2e6ee] px-3 py-3">
        <div className="mb-2 flex items-center justify-between px-1 text-xs text-[#6b7280]">
          <span>Session mode</span>
          <span className="font-mono-code text-[#4b5563]">{authMode}</span>
        </div>
        <button
          type="button"
          onClick={onLogout}
          className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-sm font-medium text-[#4b5563] hover:bg-white hover:text-[#111827]"
        >
          <LogOut className="h-4 w-4" />
          <span>Sign out</span>
        </button>
      </div>
    </div>
  );
}

export function Shell({ currentRoute, onNavigate, onLogout, authMode, children }: ShellProps) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const handleNav = (route: NavRoute) => {
    setMobileMenuOpen(false);
    onNavigate(route);
  };

  return (
    <div className="flex min-h-screen bg-[#f7f8fa]">
      {/* Desktop navigation rail */}
      <aside className="hidden w-[228px] shrink-0 border-r border-[#e2e6ee] bg-[#eff1f5] lg:block">
        <div className="sticky top-0 h-screen">
          <SidebarContent
            currentRoute={currentRoute}
            onNavigate={handleNav}
            onLogout={onLogout}
            authMode={authMode}
          />
        </div>
      </aside>

      {/* Mobile drawer */}
      {mobileMenuOpen ? (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <button
            type="button"
            aria-label="Close navigation menu"
            onClick={() => setMobileMenuOpen(false)}
            className="fixed inset-0 bg-[#111827]/40"
          />
          <aside className="relative z-10 flex h-full w-[248px] flex-col border-r border-[#e2e6ee] bg-[#eff1f5] shadow-xl">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(false)}
              aria-label="Close menu"
              className="absolute right-2.5 top-3 rounded-md p-1.5 text-[#4b5563] hover:bg-white"
            >
              <X className="h-4 w-4" />
            </button>
            <SidebarContent
              currentRoute={currentRoute}
              onNavigate={handleNav}
              onLogout={onLogout}
              authMode={authMode}
            />
          </aside>
        </div>
      ) : null}

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile header */}
        <header className="flex h-14 items-center justify-between border-b border-[#e2e6ee] bg-white px-4 lg:hidden">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open menu"
              className="rounded-md p-1.5 text-[#4b5563] hover:bg-[#eff1f5]"
            >
              <Menu className="h-5 w-5" />
            </button>
            <img
              src="/ui/app-icon.jpg"
              alt="AI Gateway"
              className="h-6 w-6 shrink-0 rounded-lg object-cover ring-1 ring-[#111827]/10"
            />
            <span className="text-sm font-semibold text-[#111827]">AI Gateway</span>
          </div>
          <button
            type="button"
            onClick={onLogout}
            className="rounded-md px-2.5 py-1.5 text-xs font-medium text-[#4b5563] hover:bg-[#eff1f5] hover:text-[#111827]"
          >
            Sign out
          </button>
        </header>

        <main className="min-w-0 flex-1">{children}</main>
      </div>
    </div>
  );
}
