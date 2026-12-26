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

const SUPPORTED_SITES: SiteKey[] = ['artstation', 'x'];
const MAX_COOKIE_BYTES = 512 * 1024;

interface CredentialsPageProps {
  galleryEnabled: boolean;
}

export function CredentialsPage({ galleryEnabled }: CredentialsPageProps) {
  const { lang, t, tCode } = useI18n();
  const [items, setItems] = useState<SiteCredentialSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Upload modal state
  const [uploadSite, setUploadSite] = useState<SiteKey | null>(null);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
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

  const openUpload = (site: SiteKey) => {
    setUploadSite(site);
    setUploadFile(null);
    setUploadErr(null);
  };

  const selectFile = (file: File | null) => {
    setUploadErr(null);
    if (!file) {
      setUploadFile(null);
      return;
    }
    if (file.size > MAX_COOKIE_BYTES) {
      setUploadErr(t('cred.uploadFileTooLarge'));
      setUploadFile(null);
      return;
    }
    setUploadFile(file);
  };

  const submitUpload = async () => {
    if (!uploadSite || !uploadFile || busy) return;
    setBusy(true);
    setUploadErr(null);
    try {
      const existing = bySite.get(uploadSite);
      const res = await api.importCookie(
        uploadSite,
        uploadFile,
        existing ? existing.affected : undefined
      );
      setNotice(
        t('cred.importSuccess', {
          site: t(`site.${uploadSite}`),
          affected: res.affected,
        })
      );
      setUploadSite(null);
      setUploadFile(null);
      await fetchCookies();
    } catch (err) {
      setUploadErr(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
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
            site: t(`site.${site}`),
            entries: res.valid_entries,
          })
        );
      } else {
        setNotice(
          t('cred.checkSuccess', {
            site: t(`site.${site}`),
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
      setNotice(t('cred.removeSuccess', { site: t(`site.${removeTarget.site}`) }));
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

  const uploadExisting = uploadSite ? bySite.get(uploadSite) : undefined;

  return (
    <div className="tasks-page">
      <div className="page-heading">
        <h1>{t('cred.title')}</h1>
        <button
          type="button"
          className="button"
          onClick={() => void fetchCookies()}
          disabled={loading || busy}
        >
          <RefreshCw size={14} className={loading ? 'spin' : undefined} aria-hidden="true" />
          {t('common.refresh')}
        </button>
      </div>

      <p className="muted">{t('cred.desc')}</p>

      <ErrorMessage message={error} onDismiss={() => setError(null)} />
      <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />

      <div className="cred-grid">
        {SUPPORTED_SITES.map((site) => {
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
                  <h2>{t(`site.${site}`)}</h2>
                  {statusEl}
                </div>
                <div className="cred-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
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
                            site: t(`site.${site}`),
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
          uploadSite
            ? t('cred.uploadTitle', {
                action: uploadExisting ? t('cred.replaceBtn') : t('cred.importBtn'),
                site: t(`site.${uploadSite}`),
              })
            : ''
        }
        onClose={() => !busy && setUploadSite(null)}
        footer={
          <>
            <button
              type="button"
              className="button"
              onClick={() => setUploadSite(null)}
              disabled={busy}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || !uploadFile}
              onClick={() => void submitUpload()}
            >
              {busy ? t('common.saving') : t('common.confirm')}
            </button>
          </>
        }
      >
        <ErrorMessage message={uploadErr} onDismiss={() => setUploadErr(null)} />

        {uploadExisting && uploadExisting.affected > 0 ? (
          <div className="dl-banner dl-banner-warn" style={{ marginBottom: 14 }}>
            <div className="dl-banner-content">
              <ShieldAlert size={17} aria-hidden="true" />
              <span>
                {t('cred.uploadReplaceWarn', { count: uploadExisting.affected })}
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
            selectFile(dropped);
          }}
        >
          <Upload size={22} aria-hidden="true" />
          <p className="muted">{t('cred.uploadDropHint')}</p>
          <input
            ref={fileInputRef}
            type="file"
            accept=".txt,text/plain"
            style={{ display: 'none' }}
            onChange={(e) => selectFile(e.target.files?.[0] ?? null)}
          />
          <button
            type="button"
            className="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={busy}
          >
            {t('cred.uploadChooseFile')}
          </button>
          {uploadFile ? (
            <strong style={{ fontSize: 13 }}>
              {t('cred.uploadSelectedFile', {
                name: uploadFile.name,
                size: formatBytes(uploadFile.size),
              })}
            </strong>
          ) : null}
        </div>
      </Modal>

      <ConfirmModal
        open={removeTarget !== null}
        title={
          removeTarget
            ? t('cred.removeConfirmTitle', { site: t(`site.${removeTarget.site}`) })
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
            ? t('cred.restoreConfirmTitle', { site: t(`site.${restoreTarget.site}`) })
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
