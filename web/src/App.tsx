import { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import { type NavRoute, Shell } from './components/Shell';
import { getAuthMe, logoutAdmin, setUnauthorizedHandler } from './lib/api';
import { LoginPage } from './pages/LoginPage';

const OverviewPage = lazy(() =>
  import('./pages/OverviewPage').then((mod) => ({ default: mod.OverviewPage })),
);
const VirtualKeysPage = lazy(() =>
  import('./pages/VirtualKeysPage').then((mod) => ({ default: mod.VirtualKeysPage })),
);
const ProvidersPage = lazy(() =>
  import('./pages/ProvidersPage').then((mod) => ({ default: mod.ProvidersPage })),
);
const CliAccountsPage = lazy(() =>
  import('./pages/CliAccountsPage').then((mod) => ({ default: mod.CliAccountsPage })),
);
const LogsPage = lazy(() => import('./pages/LogsPage').then((mod) => ({ default: mod.LogsPage })));
const PlaygroundPage = lazy(() =>
  import('./pages/PlaygroundPage').then((mod) => ({ default: mod.PlaygroundPage })),
);

const ROUTE_PATHS: Record<NavRoute, string> = {
  overview: '/ui/',
  keys: '/ui/keys',
  providers: '/ui/providers',
  'cli-accounts': '/ui/cli-accounts',
  logs: '/ui/logs',
  playground: '/ui/playground',
};

function parseRoute(pathname: string): NavRoute {
  const cleaned = pathname.replace(/\/+$/, '') || '/ui';
  if (cleaned === '/ui/keys' || cleaned === '/ui/virtual-keys') {
    return 'keys';
  }
  if (cleaned === '/ui/providers') {
    return 'providers';
  }
  if (cleaned === '/ui/cli-accounts') {
    return 'cli-accounts';
  }
  if (cleaned === '/ui/logs') {
    return 'logs';
  }
  if (cleaned === '/ui/playground') {
    return 'playground';
  }
  return 'overview';
}

function PageFallback() {
  return (
    <div className="flex h-64 items-center justify-center px-6 text-sm text-[#6b7280]">
      Loading view...
    </div>
  );
}

export function App() {
  const [authState, setAuthState] = useState<'checking' | 'authenticated' | 'unauthenticated'>(
    'checking',
  );
  const [authMode, setAuthMode] = useState<'cookie' | 'bearer'>('cookie');
  const [route, setRoute] = useState<NavRoute>(() => parseRoute(window.location.pathname));

  const checkSession = useCallback(async (signal?: AbortSignal) => {
    try {
      const me = await getAuthMe(signal);
      setAuthMode(me.authMode);
      setAuthState('authenticated');
    } catch {
      if (!signal?.aborted) {
        setAuthState('unauthenticated');
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void checkSession(controller.signal);
    return () => controller.abort();
  }, [checkSession]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthState('unauthenticated');
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    const handlePopState = () => {
      setRoute(parseRoute(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const handleNavigate = useCallback((nextRoute: NavRoute, search?: string) => {
    const basePath = ROUTE_PATHS[nextRoute];
    const normalizedSearch = search ? (search.startsWith('?') ? search : `?${search}`) : '';
    const targetUrl = `${basePath}${normalizedSearch}`;
    if (`${window.location.pathname}${window.location.search}` !== targetUrl) {
      window.history.pushState(null, '', targetUrl);
    }
    setRoute(nextRoute);
  }, []);

  const handleLoginSuccess = useCallback(() => {
    setAuthMode('cookie');
    setAuthState('authenticated');
    void checkSession();
  }, [checkSession]);

  const handleLogout = useCallback(async () => {
    try {
      await logoutAdmin();
    } catch {
      // Clear local session gate even if cookie was already expired.
    }
    setAuthState('unauthenticated');
  }, []);

  if (authState === 'checking') {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#f7f8fa] text-sm text-[#4b5563]">
        Checking session...
      </div>
    );
  }

  if (authState === 'unauthenticated') {
    return <LoginPage onSuccess={handleLoginSuccess} />;
  }

  let pageNode = <OverviewPage onNavigate={handleNavigate} />;
  if (route === 'keys') {
    pageNode = <VirtualKeysPage />;
  } else if (route === 'providers') {
    pageNode = <ProvidersPage onNavigate={handleNavigate} />;
  } else if (route === 'cli-accounts') {
    pageNode = <CliAccountsPage onNavigate={handleNavigate} />;
  } else if (route === 'logs') {
    pageNode = <LogsPage />;
  } else if (route === 'playground') {
    pageNode = <PlaygroundPage />;
  }

  return (
    <Shell
      currentRoute={route}
      onNavigate={handleNavigate}
      onLogout={handleLogout}
      authMode={authMode}
    >
      <Suspense fallback={<PageFallback />}>{pageNode}</Suspense>
    </Shell>
  );
}
