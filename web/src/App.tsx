import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Download,
  History,
  KeyRound,
  Loader2,
  LogOut,
  Settings,
} from 'lucide-react';
import { applyTheme, initialTheme, type ThemeMode } from '../lib/theme.mjs';
import { api, setUnauthorizedHandler } from './api/client';
import { AddGalleryModal } from './components/AddGalleryModal';
import { Brand } from './components/Brand';
import { LanguageSelect, ThemeToggle } from './components/Controls';
import { TaskDetailModal } from './components/TaskDetailModal';
import {
  I18nContext,
  initialLanguage,
  type Language,
  persistLanguage,
  translate,
  translateCode,
} from './i18n';
import { CredentialsPage } from './pages/CredentialsPage';
import { HistoryPage } from './pages/HistoryPage';
import { LoginPage } from './pages/LoginPage';
import { QueuePage } from './pages/QueuePage';
import { SettingsPage } from './pages/SettingsPage';
import type { AccountSource, PageId, SettingsData, SystemStatus } from './types';

function pageFromPathname(pathname: string): PageId {
  if (pathname.startsWith('/history')) return 'history';
  if (pathname.startsWith('/credentials')) return 'credentials';
  if (pathname.startsWith('/settings')) return 'settings';
  return 'queue';
}

function pathnameForPage(page: PageId): string {
  if (page === 'queue') return '/';
  return `/${page}`;
}

export function App() {
  const [lang, setLangState] = useState<Language>(() => initialLanguage());
  const [theme, setThemeState] = useState<ThemeMode>(() => initialTheme());
  const [page, setPageState] = useState<PageId>(() => pageFromPathname(window.location.pathname));

  const [checkingAuth, setCheckingAuth] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [version, setVersion] = useState('0.1.0');

  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null);
  const [connected, setConnected] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [settingsData, setSettingsData] = useState<SettingsData | null>(null);
  const [accounts, setAccounts] = useState<AccountSource[]>([]);

  const [addModalOpen, setAddModalOpen] = useState(false);
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const [historyBatchId, setHistoryBatchId] = useState<string | null>(null);
  const [queueRefreshTick, setQueueRefreshTick] = useState(0);

  const setLang = useCallback((next: Language) => {
    setLangState(next);
    persistLanguage(next);
  }, []);

  useEffect(() => {
    persistLanguage(lang);
  }, [lang]);

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setThemeState((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const navigate = useCallback((next: PageId) => {
    setPageState(next);
    const target = pathnameForPage(next);
    if (window.location.pathname !== target) {
      window.history.pushState(null, '', target);
    }
  }, []);

  useEffect(() => {
    const onPopState = () => {
      setPageState(pageFromPathname(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const i18nValue = useMemo(
    () => ({
      lang,
      setLang,
      t: (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
        translate(lang, key, vars),
      tCode: (code: string | null | undefined) => translateCode(lang, code),
    }),
    [lang, setLang]
  );

  const loadWorkspaceBootstrap = useCallback(async () => {
    try {
      const [sys, cfg, accs] = await Promise.all([
        api.systemStatus(),
        api.getSettings(),
        api.listAccounts(),
      ]);
      setSystemStatus(sys);
      setVersion(sys.version);
      setConnected(true);
      setLastUpdated(Date.now() / 1000);
      setSettingsData(cfg);
      setAccounts(accs);
    } catch {
      // Page-level fetches will surface detailed errors
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthenticated(false);
      setAddModalOpen(false);
      setDetailTaskId(null);
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    let active = true;
    const check = async () => {
      try {
        const res = await api.authStatus();
        if (!active) return;
        setVersion(res.version || '0.1.0');
        setAuthenticated(res.authenticated);
        if (res.authenticated) {
          await loadWorkspaceBootstrap();
        }
      } catch {
        if (!active) return;
        setAuthenticated(false);
      } finally {
        if (active) setCheckingAuth(false);
      }
    };
    void check();
    return () => {
      active = false;
    };
  }, [loadWorkspaceBootstrap]);

  const handleLogout = async () => {
    try {
      await api.logout();
    } catch {
      // Ignore network errors on logout
    }
    setAuthenticated(false);
    setSystemStatus(null);
    setSettingsData(null);
    setAccounts([]);
    setAddModalOpen(false);
    setDetailTaskId(null);
  };

  const handleAuthenticated = () => {
    setAuthenticated(true);
    navigate('queue');
    void loadWorkspaceBootstrap();
  };

  const galleryEnabled = systemStatus?.channels.gallery.enabled ?? false;

  return (
    <I18nContext.Provider value={i18nValue}>
      {checkingAuth ? (
        <div className="startup">
          <Loader2 size={24} className="spin" aria-label={i18nValue.t('common.loading')} />
        </div>
      ) : !authenticated ? (
        <LoginPage
          version={version}
          theme={theme}
          onToggleTheme={toggleTheme}
          onAuthenticated={handleAuthenticated}
        />
      ) : (
        <div className="app-shell">
          <aside className="sidebar">
            <Brand version={version} />
            <nav className="main-nav" aria-label="Main">
              <button
                type="button"
                className={page === 'queue' ? 'active' : undefined}
                onClick={() => navigate('queue')}
              >
                <Download size={17} aria-hidden="true" />
                <span>{i18nValue.t('nav.queue')}</span>
              </button>
              <button
                type="button"
                className={page === 'history' ? 'active' : undefined}
                onClick={() => navigate('history')}
              >
                <History size={17} aria-hidden="true" />
                <span>{i18nValue.t('nav.history')}</span>
              </button>
              <button
                type="button"
                className={page === 'credentials' ? 'active' : undefined}
                onClick={() => navigate('credentials')}
              >
                <KeyRound size={17} aria-hidden="true" />
                <span>{i18nValue.t('nav.credentials')}</span>
              </button>
              <button
                type="button"
                className={page === 'settings' ? 'active' : undefined}
                onClick={() => navigate('settings')}
              >
                <Settings size={17} aria-hidden="true" />
                <span>{i18nValue.t('nav.settings')}</span>
              </button>
            </nav>

            <div className="sidebar-footer">
              <div className="sidebar-controls">
                <LanguageSelect />
                <ThemeToggle theme={theme} onToggle={toggleTheme} />
              </div>
              <div className="sidebar-identity">
                <span className="sidebar-identity-name">{i18nValue.t('app.admin')}</span>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => void handleLogout()}
                >
                  <LogOut size={14} aria-hidden="true" />
                  <span>{i18nValue.t('common.logout')}</span>
                </button>
              </div>
            </div>
          </aside>

          <main className="workspace">
            <div className="main-content">
              {page === 'queue' ? (
                <QueuePage
                  systemStatus={systemStatus}
                  connected={connected}
                  lastUpdated={lastUpdated}
                  refreshTick={queueRefreshTick}
                  onSystemStatusChange={(sys, isConn, ts) => {
                    setSystemStatus(sys);
                    setVersion(sys.version);
                    setConnected(isConn);
                    setLastUpdated(ts);
                  }}
                  onOpenAddModal={() => setAddModalOpen(true)}
                  onOpenDetail={(id) => setDetailTaskId(id)}
                  onGoHistory={() => navigate('history')}
                  onGoCredentials={() => navigate('credentials')}
                  onGoSettings={() => navigate('settings')}
                />
              ) : null}

              {page === 'history' ? (
                <HistoryPage
                  initialBatchId={historyBatchId}
                  galleryEnabled={galleryEnabled}
                  onClearInitialBatch={() => setHistoryBatchId(null)}
                  onOpenDetail={(id) => setDetailTaskId(id)}
                  onAccountsLoaded={setAccounts}
                />
              ) : null}

              {page === 'credentials' ? (
                <CredentialsPage galleryEnabled={galleryEnabled} />
              ) : null}

              {page === 'settings' ? (
                <SettingsPage
                  systemStatus={systemStatus}
                  onSettingsSaved={(cfg, sys) => {
                    setSettingsData(cfg);
                    setSystemStatus(sys);
                    setVersion(sys.version);
                  }}
                />
              ) : null}
            </div>
          </main>

          <AddGalleryModal
            open={addModalOpen}
            defaultOutputFormat={settingsData?.output_format ?? 'folder'}
            defaultTargetSubdir={settingsData?.default_target_subdir ?? ''}
            accounts={accounts}
            onClose={() => setAddModalOpen(false)}
            onSubmitted={() => {
              setQueueRefreshTick((n) => n + 1);
            }}
            onGoCredentials={() => navigate('credentials')}
            onViewBatch={(batchId) => {
              setHistoryBatchId(batchId);
              navigate('history');
            }}
          />

          <TaskDetailModal taskId={detailTaskId} onClose={() => setDetailTaskId(null)} />
        </div>
      )}
    </I18nContext.Provider>
  );
}
