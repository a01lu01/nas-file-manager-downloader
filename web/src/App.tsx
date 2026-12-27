import { useCallback, useEffect, useMemo, useState } from 'react';
import { Download, History, KeyRound, Loader2, LogOut, Settings } from 'lucide-react';
import { applyTheme, initialTheme, type ThemeMode } from '../lib/theme.mjs';
import { api, setUnauthorizedHandler } from './api/client';
import { AddFilesModal } from './components/AddFilesModal';
import { Modal } from './components/Modal';
import { AddGalleryModal } from './components/AddGalleryModal';
import { Brand } from './components/Brand';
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
import type { PageId, SystemStatus } from './types';
import { SiteContext } from './site-context';

const LOGOUT_PENDING = 'nfm-downloader-logout-pending';

function pendingLogout() {
  try {
    return sessionStorage.getItem(LOGOUT_PENDING) === '1';
  } catch {
    return false;
  }
}

function rememberLogout(pending: boolean) {
  try {
    if (pending) sessionStorage.setItem(LOGOUT_PENDING, '1');
    else sessionStorage.removeItem(LOGOUT_PENDING);
  } catch {
    // The in-memory lock still protects the current page.
  }
}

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
  const [version, setVersion] = useState('');
  const [siteLoadFailed, setSiteLoadFailed] = useState(false);
  const [siteRetry, setSiteRetry] = useState(0);

  const [systemStatus, setSystemStatus] = useState<SystemStatus | null>(null);
  const [connected, setConnected] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [locked, setLocked] = useState(pendingLogout);
  const [loggingOut, setLoggingOut] = useState(false);

  const [addModalOpen, setAddModalOpen] = useState<false | 'choose' | 'gallery' | 'files'>(false);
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

  useEffect(() => {
    const title = authenticated ? i18nValue.t(`nav.${page}`) : i18nValue.t('login.title');
    document.title = title + ' · ' + i18nValue.t('app.name');
  }, [authenticated, i18nValue, page]);

  const clearWorkspace = useCallback(() => {
    setAuthenticated(false);
    setSystemStatus(null);
    setConnected(false);
    setLastUpdated(null);
    setAddModalOpen(false);
    setDetailTaskId(null);
    setHistoryBatchId(null);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(clearWorkspace);
    return () => setUnauthorizedHandler(null);
  }, [clearWorkspace]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const check = async () => {
      try {
        const res = await api.authStatus(signal);
        if (signal.aborted) return;
        setVersion(res.version);
        if (!res.authenticated) {
          rememberLogout(false);
          setLocked(false);
        }
        setAuthenticated(res.authenticated && !pendingLogout());
      } catch {
        if (!signal.aborted) setAuthenticated(false);
      } finally {
        if (!signal.aborted) setCheckingAuth(false);
      }
    };
    void check();
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!authenticated || page === 'queue') return;
    const controller = new AbortController();
    setSiteLoadFailed(false);
    api
      .systemStatus(controller.signal)
      .then((sys) => {
        if (!controller.signal.aborted) setSystemStatus(sys);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setConnected(false);
          setSiteLoadFailed(true);
        }
      });
    return () => controller.abort();
  }, [authenticated, page, siteRetry]);

  const handleLogout = async () => {
    if (loggingOut) return;
    rememberLogout(true);
    setLocked(true);
    setLoggingOut(true);
    clearWorkspace();
    try {
      await api.logout();
      rememberLogout(false);
      setLocked(false);
    } catch {
      // Keep the workspace unmounted until logout is confirmed.
    } finally {
      setLoggingOut(false);
    }
  };

  const handleAuthenticated = () => {
    setAuthenticated(true);
    navigate('queue');
  };

  const filesEnabled = !!systemStatus?.channels.files?.enabled;
  const galleryEnabled = systemStatus?.channels.gallery.enabled ?? false;

  return (
    <SiteContext.Provider value={systemStatus?.sites ?? []}>
      <I18nContext.Provider value={i18nValue}>
        {checkingAuth ? (
          <div className="startup">
            <Loader2 size={24} className="spin" aria-label={i18nValue.t('common.loading')} />
          </div>
        ) : locked ? (
          <div className="login-page">
            <section className="login-panel">
              <Brand version={version} />
              <p role="status">
                {i18nValue.t(loggingOut ? 'login.loggingOut' : 'login.logoutUnknown')}
              </p>
              <button
                type="button"
                className="primary"
                disabled={loggingOut}
                onClick={() => void handleLogout()}
              >
                {i18nValue.t('login.retryLogout')}
              </button>
            </section>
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
              <nav className="main-nav" aria-label={i18nValue.t('nav.main')}>
                <button
                  type="button"
                  className={page === 'queue' ? 'active' : undefined}
                  aria-current={page === 'queue' ? 'page' : undefined}
                  onClick={() => navigate('queue')}
                >
                  <Download size={19} aria-hidden="true" />
                  <span>{i18nValue.t('nav.queue')}</span>
                </button>
                <button
                  type="button"
                  className={page === 'history' ? 'active' : undefined}
                  aria-current={page === 'history' ? 'page' : undefined}
                  onClick={() => navigate('history')}
                >
                  <History size={19} aria-hidden="true" />
                  <span>{i18nValue.t('nav.history')}</span>
                </button>
                <button
                  type="button"
                  className={page === 'credentials' ? 'active' : undefined}
                  aria-current={page === 'credentials' ? 'page' : undefined}
                  onClick={() => navigate('credentials')}
                >
                  <KeyRound size={19} aria-hidden="true" />
                  <span>{i18nValue.t('nav.credentials')}</span>
                </button>
                <button
                  type="button"
                  className={page === 'settings' ? 'active' : undefined}
                  aria-current={page === 'settings' ? 'page' : undefined}
                  onClick={() => navigate('settings')}
                >
                  <Settings size={19} aria-hidden="true" />
                  <span>{i18nValue.t('nav.settings')}</span>
                </button>
              </nav>

              <div className="sidebar-footer">
                <div className="sidebar-identity">
                  <span className="sidebar-identity-name">{i18nValue.t('app.admin')}</span>
                  <button type="button" className="text-button" onClick={() => void handleLogout()}>
                    <LogOut size={17} aria-hidden="true" />
                    <span>{i18nValue.t('common.logout')}</span>
                  </button>
                </div>
              </div>
            </aside>

            <main className="workspace">
              <div className="main-content">
                {page !== 'queue' && siteLoadFailed ? (
                  <div className="dl-banner dl-banner-warn" role="alert">
                    <span>{i18nValue.t('site.loadFailed')}</span>
                    <button
                      type="button"
                      className="button"
                      onClick={() => setSiteRetry((n) => n + 1)}
                    >
                      {i18nValue.t('common.refresh')}
                    </button>
                  </div>
                ) : null}
                {page === 'queue' ? (
                  <QueuePage
                    systemStatus={systemStatus}
                    connected={connected}
                    lastUpdated={lastUpdated}
                    refreshTick={queueRefreshTick}
                    onSystemStatusChange={(sys, isConn, ts) => {
                      setSystemStatus(sys);
                      if (sys) setVersion(sys.version);
                      setConnected(isConn);
                      setLastUpdated(ts);
                    }}
                    onOpenAddModal={() =>
                      setAddModalOpen(
                        filesEnabled ? (galleryEnabled ? 'choose' : 'files') : 'gallery'
                      )
                    }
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
                    filesEnabled={filesEnabled}
                    siteCounts={systemStatus?.site_counts}
                    onClearInitialBatch={() => setHistoryBatchId(null)}
                    onOpenDetail={(id) => setDetailTaskId(id)}
                  />
                ) : null}

                {page === 'credentials' ? (
                  <CredentialsPage galleryEnabled={galleryEnabled} />
                ) : null}

                {page === 'settings' ? (
                  <SettingsPage
                    systemStatus={systemStatus}
                    theme={theme}
                    onToggleTheme={toggleTheme}
                    onSettingsSaved={(cfg, sys) => {
                      if (sys) {
                        setSystemStatus(sys);
                        setVersion(sys.version);
                      } else {
                        setConnected(false);
                        setSystemStatus(
                          (prev) =>
                            prev && {
                              ...prev,
                              channels: {
                                ...prev.channels,
                                files: { ...prev.channels.files, ...cfg.channels.files },
                                gallery: {
                                  ...prev.channels.gallery,
                                  ...cfg.channels.gallery,
                                },
                              },
                            }
                        );
                      }
                    }}
                  />
                ) : null}
              </div>
            </main>

            <Modal
              open={addModalOpen === 'choose'}
              title={i18nValue.t('file.addTask')}
              onClose={() => setAddModalOpen(false)}
            >
              <div className="dl-channel-tools">
                <button className="primary" onClick={() => setAddModalOpen('gallery')}>
                  {i18nValue.t('queue.addGallery')}
                </button>
                <button className="button" onClick={() => setAddModalOpen('files')}>
                  {i18nValue.t('file.add')}
                </button>
              </div>
            </Modal>
            {addModalOpen === 'files' && (
              <AddFilesModal
                onClose={() => setAddModalOpen(false)}
                onSubmitted={() => setQueueRefreshTick((n) => n + 1)}
                onViewBatch={(id) => {
                  setAddModalOpen(false);
                  setHistoryBatchId(id);
                  navigate('history');
                }}
              />
            )}
            <AddGalleryModal
              open={addModalOpen === 'gallery'}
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

            <TaskDetailModal
              key={detailTaskId}
              taskId={detailTaskId}
              onRestart={() => setQueueRefreshTick((n) => n + 1)}
              onClose={() => setDetailTaskId(null)}
            />
          </div>
        )}
      </I18nContext.Provider>
    </SiteContext.Provider>
  );
}
