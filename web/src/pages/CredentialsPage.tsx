import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  KeyRound,
  Play,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Upload,
} from 'lucide-react';
import { api, ApiError, restoreWaiting, type WaitingSnapshot } from '../api/client';
import { useLatestRequest } from '../utils/polling';
import { ConfirmModal } from '../components/ConfirmModal';
import { ErrorMessage, NoticeBanner } from '../components/Controls';
import { Modal } from '../components/Modal';
import { useI18n } from '../i18n';
import type { SiteCredentialSummary, SiteKey } from '../types';
import { formatBytes, formatTimestamp } from '../utils/format';
import { useSites } from '../site-context';
import {
  extractSiteCookies,
  type SiteCookieMatch,
  siteName,
  visibleSites,
} from '../utils/sites';

interface CredentialsPageProps {
  galleryEnabled: boolean;
}

interface ParsedImportState {
  sourceName: string;
  sourceSize: number;
  matches: SiteCookieMatch[];
  ignoredCount: number;
  selectedSites: SiteKey[];
}

export function CredentialsPage({ galleryEnabled }: CredentialsPageProps) {
  const { lang, t, tCode } = useI18n();
  const sites = useSites().filter((s) => s.cookie_domains.length);
  const [showAllSites, setShowAllSites] = useState(false);
  const [items, setItems] = useState<SiteCredentialSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Upload modal state
  // null closes the modal. An empty key enables full-browser split import across all sites.
  const [uploadSite, setUploadSite] = useState<SiteKey | null>(null);
  const [parsedImport, setParsedImport] = useState<ParsedImportState | null>(null);
  const [detecting, setDetecting] = useState(false);
  const readId = useRef(0);
  const [uploadErr, setUploadErr] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Remove / Restore confirmation state
  const [removeTarget, setRemoveTarget] = useState<SiteCredentialSummary | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<(WaitingSnapshot & { site: SiteKey }) | null>(null);

  const fetchCookies = useLatestRequest(async (signal) => {
    setLoading(true);
    try {
      const list = await api.listCookies(signal);
      if (!signal.aborted) setItems(list);
    } catch (err) {
      if (signal.aborted) return;
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  });

  useEffect(() => {
    void fetchCookies();
  }, [fetchCookies]);

  const bySite = new Map<SiteKey, SiteCredentialSummary>();
  for (const item of items) {
    bySite.set(item.site, item);
  }

  const openUpload = (site: SiteKey | null) => {
    readId.current += 1;
    setUploadSite(site);
    setParsedImport(null);
    setDetecting(false);
    setIsDragging(false);
    setUploadErr(null);
  };

  const selectFile = async (file: File | null) => {
    if (busy || !file || uploadSite === null) return;
    const id = ++readId.current;
    setParsedImport(null);
    setUploadErr(null);
    setDetecting(true);
    const result = await extractSiteCookies(file, sites, uploadSite || undefined);
    if (readId.current !== id) return;
    setDetecting(false);
    if (result.error || !result.matches) {
      setUploadErr(tCode(result.error ?? 'invalid_cookie_file'));
      return;
    }
    const selectable = result.matches.filter((m) => !m.oversized).map((m) => m.site);
    setParsedImport({
      sourceName: file.name,
      sourceSize: file.size,
      matches: result.matches,
      ignoredCount: result.ignoredCount,
      selectedSites: selectable,
    });
  };

  const toggleSelectedSite = (site: SiteKey) => {
    setParsedImport((prev) => {
      if (!prev) return prev;
      const exists = prev.selectedSites.includes(site);
      return {
        ...prev,
        selectedSites: exists
          ? prev.selectedSites.filter((s) => s !== site)
          : [...prev.selectedSites, site],
      };
    });
  };

  const submitUpload = async () => {
    if (!parsedImport || busy || detecting) return;
    const chosen = parsedImport.matches.filter(
      (m) => !m.oversized && parsedImport.selectedSites.includes(m.site)
    );
    if (!chosen.length) return;
    setBusy(true);
    setUploadErr(null);
    setError(null);
    setNotice(null);

    if (chosen.length === 1) {
      const target = chosen[0];
      try {
        const res = await api.importCookie(
          target.site,
          target.file,
          bySite.get(target.site)?.affected
        );
        setNotice(
          t('cred.importSuccess', {
            site: siteName(sites, target.site),
            affected: res.affected,
          })
        );
        openUpload(null);
        await fetchCookies();
      } catch (err) {
        setUploadErr(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
      } finally {
        setBusy(false);
      }
      return;
    }

    let ok = 0;
    const failures: string[] = [];
    for (const target of chosen) {
      try {
        await api.importCookie(target.site, target.file, bySite.get(target.site)?.affected);
        ok += 1;
      } catch (err) {
        const reason = err instanceof ApiError ? tCode(err.code) : tCode('network_error');
        failures.push(t('cred.splitItemFailed', { site: siteName(sites, target.site), reason }));
      }
    }
    if (ok > 0) {
      setNotice(t('cred.splitResultSummary', { ok, fail: failures.length }));
    }
    if (failures.length > 0) {
      setError(failures.join(' / '));
    }
    openUpload(null);
    await fetchCookies();
    setBusy(false);
  };

  const handleCheck = async (site: SiteKey) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.checkCookie(site);
      if (res.invalid) {
        setError(
          t('cred.checkInvalid', {
            site: siteName(sites, site),
            entries: res.valid_entries,
          })
        );
      } else {
        setNotice(
          t('cred.checkSuccess', {
            site: siteName(sites, site),
            entries: res.valid_entries,
          })
        );
      }
      await fetchCookies();
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async () => {
    if (!removeTarget || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteCookie(removeTarget.site, removeTarget.affected);
      setNotice(t('cred.removeSuccess', { site: siteName(sites, removeTarget.site) }));
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setRemoveTarget(null);
      await fetchCookies();
      setBusy(false);
    }
  };

  const prepareRestore = async (info: SiteCredentialSummary) => {
    if (busy || loading) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const snapshot = await api.waiting(info.site);
      if (snapshot.ids.length !== info.waiting_auth) {
        setError(tCode('confirm_affected_tasks'));
        await fetchCookies();
      } else {
        setRestoreTarget({ ...snapshot, site: info.site });
      }
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
      await fetchCookies();
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreWaiting = async () => {
    if (!restoreTarget || busy) return;
    setBusy(true);
    const { results, error: interrupted } = await restoreWaiting(restoreTarget.site, restoreTarget);
    const failures = results.filter((r) => r.error);
    const ok = results.length - failures.length;
    if (results.length) setNotice(t('cred.restoreSuccess', { ok, fail: failures.length }));
    const details = failures.map((r) => r.id.slice(0, 12) + ' · ' + tCode(r.error));
    if (interrupted) details.unshift(tCode(interrupted));
    setError(details.join(' / ') || null);
    setRestoreTarget(null);
    await fetchCookies();
    setBusy(false);
  };

  const isSingleMode = Boolean(uploadSite);
  const singleExisting = uploadSite ? bySite.get(uploadSite) : undefined;
  const selectedCount = parsedImport
    ? parsedImport.matches.filter(
        (m) => !m.oversized && parsedImport.selectedSites.includes(m.site)
      ).length
    : 0;
  const cards = visibleSites(sites, showAllSites, [...bySite.keys()]);

  return (
    <div className="tasks-page">
      <div className="page-heading">
        <h1>{t('cred.title')}</h1>
        <div className="page-heading-actions">
          <button type="button" className="primary"
            onClick={() => openUpload('')} disabled={!sites.length || loading || busy}>
            <Upload size={14} aria-hidden="true" />
            {t('cred.autoImport')}
          </button>
          <button type="button" className="button"
            onClick={() => void fetchCookies()} disabled={loading || busy}>
            <RefreshCw size={14} className={loading ? 'spin' : undefined} aria-hidden="true" />
            {t('common.refresh')}
          </button>
        </div>
      </div>

      {sites.some((s) => !s.default_visible && !bySite.has(s.key)) ? (
        <label className="add-check-label">
          <input type="checkbox" checked={showAllSites}
            onChange={(e) => setShowAllSites(e.target.checked)} />
          {t('site.showAll')}
        </label>
      ) : null}
      <p className="muted">{t('cred.desc')}</p>

      <ErrorMessage message={error} onDismiss={() => setError(null)} />
      <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />

      <div className="cred-grid">
        {cards.map(({ key: site }) => {
          const info = bySite.get(site);
          const statusEl = !info ? (
            <span className="status">{t('cred.statusEmpty')}</span>
          ) : info.invalid ? (
            <span className="status status-failed">{t('cred.statusInvalid')}</span>
          ) : info.last_verified ? (
            <span className="status status-completed">{t('cred.statusVerified')}</span>
          ) : (
            <span className="status status-running">{t('cred.statusImported')}</span>
          );

          return (
            <section key={site} className="cred-card">
              <div className="cred-card-head">
                <div className="cred-card-title">
                  <KeyRound size={18} aria-hidden="true" />
                  <h2>{siteName(sites, site)}</h2>
                  {statusEl}
                </div>
                <div className="cred-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || loading}
                    onClick={() => openUpload(site)}
                  >
                    <Upload size={14} aria-hidden="true" />
                    {info ? t('cred.replaceBtn') : t('cred.importBtn')}
                  </button>
                  {info ? (
                    <>
                      <button
                        type="button"
                        className="button"
                        disabled={busy}
                        onClick={() => void handleCheck(site)}
                      >
                        <CheckCircle2 size={14} aria-hidden="true" />
                        {t('cred.checkBtn')}
                      </button>
                      <button
                        type="button"
                        className="button danger-text"
                        disabled={busy}
                        onClick={() => setRemoveTarget(info)}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                        {t('cred.removeBtn')}
                      </button>
                    </>
                  ) : null}
                </div>
              </div>

              {info ? (
                <>
                  <div className="cred-meta-grid">
                    <div className="cred-meta-item">
                      <span>{t('cred.entries')}</span>
                      <strong>{info.entries}</strong>
                    </div>
                    <div className="cred-meta-item">
                      <span>{t('cred.updatedAt')}</span>
                      <strong>{formatTimestamp(info.updated, lang)}</strong>
                    </div>
                    <div className="cred-meta-item">
                      <span>{t('cred.earliestExpiry')}</span>
                      <strong>
                        {info.earliest_expiry
                          ? formatTimestamp(info.earliest_expiry, lang)
                          : t('cred.sessionOnly')}
                      </strong>
                    </div>
                    <div className="cred-meta-item">
                      <span>{t('cred.lastVerified')}</span>
                      <strong>
                        {info.last_verified
                          ? formatTimestamp(info.last_verified, lang)
                          : t('cred.notVerifiedYet')}
                      </strong>
                    </div>
                    <div className="cred-meta-item">
                      <span>{t('cred.affectedTasks')}</span>
                      <strong>{info.affected}</strong>
                    </div>
                    <div className="cred-meta-item">
                      <span>{t('cred.waitingAuthTasks')}</span>
                      <strong>{info.waiting_auth}</strong>
                    </div>
                  </div>

                  {info.waiting_auth > 0 && !info.invalid ? (
                    <div className="dl-banner dl-banner-info">
                      <div className="dl-banner-content">
                        <ShieldAlert size={17} aria-hidden="true" />
                        <span>
                          {t('cred.restoreConfirmDesc', {
                            site: siteName(sites, site),
                            count: info.waiting_auth,
                          })}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="primary"
                        disabled={busy || loading || !galleryEnabled}
                        onClick={() => void prepareRestore(info)}
                      >
                        <Play size={14} aria-hidden="true" />
                        {t('cred.restoreBtn', { count: info.waiting_auth })}
                      </button>
                    </div>
                  ) : null}
                </>
              ) : null}
            </section>
          );
        })}
      </div>

      <Modal
        open={uploadSite !== null}
        title={
          isSingleMode && uploadSite
            ? t('cred.uploadTitle', {
                action: singleExisting ? t('cred.replaceBtn') : t('cred.importBtn'),
                site: siteName(sites, uploadSite),
              })
            : t('cred.autoImport')
        }
        onClose={() => !busy && openUpload(null)}
        footer={
          <>
            <button
              type="button"
              className="button"
              onClick={() => openUpload(null)}
              disabled={busy}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || detecting || selectedCount === 0}
              onClick={() => void submitUpload()}
            >
              {busy
                ? t('common.saving')
                : selectedCount > 1
                  ? t('cred.splitImportBtn', { count: selectedCount })
                  : t('common.confirm')}
            </button>
          </>
        }
      >
        <ErrorMessage message={uploadErr} onDismiss={() => setUploadErr(null)} />
        <p className="muted" role="status">
          {detecting
            ? t('common.loading')
            : parsedImport
              ? parsedImport.matches.length === 1 && isSingleMode
                ? t('cred.detected', {
                    site: siteName(sites, parsedImport.matches[0].site),
                    entries: parsedImport.matches[0].entries,
                  })
                : t('cred.splitPreviewSummary', {
                    count: parsedImport.matches.length,
                    ignored: parsedImport.ignoredCount,
                  })
              : t('cred.detectHint')}
        </p>

        {isSingleMode && singleExisting && singleExisting.affected > 0 ? (
          <div className="dl-banner dl-banner-warn" style={{ marginBottom: 14 }}>
            <div className="dl-banner-content">
              <ShieldAlert size={17} aria-hidden="true" />
              <span>
                {t('cred.uploadReplaceWarn', { count: singleExisting.affected })}
              </span>
            </div>
          </div>
        ) : null}

        <div
          className={`cred-dropzone${isDragging ? ' is-drag' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            const dropped = e.dataTransfer.files?.[0] ?? null;
            void selectFile(dropped);
          }}
        >
          <Upload size={22} aria-hidden="true" />
          <p className="muted">{t('cred.uploadDropHint')}</p>
          <input
            ref={fileInputRef}
            type="file"
            accept=".txt,.json,text/plain,application/json"
            style={{ display: 'none' }}
            onChange={(e) => {
              void selectFile(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            className="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={busy}
          >
            {t('cred.uploadChooseFile')}
          </button>
          {parsedImport ? (
            <strong style={{ fontSize: 13 }}>
              {t('cred.uploadSelectedFile', {
                name: parsedImport.sourceName,
                size: formatBytes(parsedImport.sourceSize),
              })}
            </strong>
          ) : null}
        </div>

        {parsedImport && (!isSingleMode || parsedImport.matches.some((m) => m.oversized)) ? (
          <div className="cred-split-list">
            {parsedImport.matches.map((match) => {
              const existing = bySite.get(match.site);
              const checked = !match.oversized && parsedImport.selectedSites.includes(match.site);
              return (
                <div
                  key={match.site}
                  className={`cred-split-item${checked ? ' is-selected' : ''}`}
                >
                  <label className="cred-split-left">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy || match.oversized}
                      onChange={() => toggleSelectedSite(match.site)}
                    />
                    <div className="cred-split-meta">
                      <strong>{siteName(sites, match.site)}</strong>
                      <span className="muted">
                        {t('cred.splitEntriesCount', { count: match.entries })} ·{' '}
                        {formatBytes(match.file.size)}
                      </span>
                      {match.oversized ? (
                        <span className="status status-failed">
                          {tCode('site_cookie_too_large')}
                        </span>
                      ) : null}
                    </div>
                  </label>
                  <div className="cred-split-tags">
                    <span className={`status${existing ? ' status-cooling' : ' status-completed'}`}>
                      {existing ? t('cred.splitActionReplace') : t('cred.splitActionNew')}
                    </span>
                    {existing && existing.affected > 0 ? (
                      <span className="status status-paused">
                        {t('cred.splitAffectedTag', { count: existing.affected })}
                      </span>
                    ) : null}
                    {existing && existing.waiting_auth > 0 ? (
                      <span className="status status-running">
                        {t('cred.splitWaitingTag', { count: existing.waiting_auth })}
                      </span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}
      </Modal>

      <ConfirmModal
        open={removeTarget !== null}
        title={
          removeTarget
            ? t('cred.removeConfirmTitle', { site: siteName(sites, removeTarget.site) })
            : ''
        }
        description={
          removeTarget
            ? t('cred.removeConfirmDesc', { count: removeTarget.affected })
            : ''
        }
        confirmLabel={t('cred.removeBtn')}
        danger
        busy={busy}
        onConfirm={() => void handleRemove()}
        onClose={() => setRemoveTarget(null)}
      />

      <ConfirmModal
        open={restoreTarget !== null}
        title={
          restoreTarget
            ? t('cred.restoreConfirmTitle', { site: siteName(sites, restoreTarget.site) })
            : ''
        }
        description={
          restoreTarget
            ? t('cred.restoreConfirmDesc', { count: restoreTarget.ids.length })
            : ''
        }
        busy={busy}
        onConfirm={() => void handleRestoreWaiting()}
        onClose={() => setRestoreTarget(null)}
      />
    </div>
  );
}
