import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, KeyRound, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { useI18n } from '../i18n';
import type { MediaKind, OutputFormat, SiteKey, TaskEntryInput } from '../types';
import { useSites } from '../site-context';
import { debouncedRequest } from '../utils/requests';
import { optionalCookie, siteName, visibleSites } from '../utils/sites';
import { formatTimestamp } from '../utils/format';
import {
  approvalChanged, editDraft, entryFor, matchDrafts, mergeReceipt, parseLinks, preflight,
  ready, type DraftRow,
} from '../utils/gallery';
import { ErrorMessage, SiteBadge } from './Controls';
import { Modal } from './Modal';

interface AddGalleryModalProps {
  open: boolean;
  onClose: () => void;
  onSubmitted: (batchId: string | null) => void;
  onGoCredentials: () => void;
  onViewBatch: (batchId: string) => void;
}

type Step = 'paste' | 'review' | 'receipt';

const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Tokyo',
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
];

export function AddGalleryModal({
  open,
  onClose,
  onSubmitted,
  onGoCredentials,
  onViewBatch,
}: AddGalleryModalProps) {
  const { lang, t, tCode } = useI18n();
  const sites = useSites();
  const accountMedia = sites.find((s) => s.kinds.includes('account'))?.media ?? [];
  const resolve = (entries: TaskEntryInput[]) => api.resolve(entries, sites);
  const [step, setStep] = useState<Step>('paste');
  const [rawText, setRawText] = useState('');
  const [drafts, setDrafts] = useState<DraftRow[]>([]);
  const [receiptBatchId, setReceiptBatchId] = useState<string | null>(null);
  const [receiptRows, setReceiptRows] = useState<ReturnType<typeof mergeReceipt>>([]);
  // A lost receipt retries the same payload and keys, without another preflight.
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [autoChecking, setAutoChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoCheck] = useState(() => debouncedRequest(300));

  // Bulk controls
  const [bulkTarget, setBulkTarget] = useState('');
  const [bulkFormat, setBulkFormat] = useState<OutputFormat>('folder');
  const [bulkAccountMode, setBulkAccountMode] = useState<'all' | 'range'>('all');
  const [bulkAccountStart, setBulkAccountStart] = useState('');
  const [bulkAccountEnd, setBulkAccountEnd] = useState('');
  const [bulkAccountTz, setBulkAccountTz] = useState('Asia/Shanghai');
  const [bulkAccountMedia, setBulkAccountMedia] = useState<MediaKind[]>([]);

  const lines = useMemo(() => parseLinks(rawText), [rawText]);

  const cancelAutoCheck = () => {
    autoCheck.cancel();
    setAutoChecking(false);
  };

  const resetAll = () => {
    cancelAutoCheck();
    setStep('paste');
    setRawText('');
    setDrafts([]);
    setReceiptBatchId(null);
    setUnconfirmed(false);
    setReceiptRows([]);
    setBulkAccountMode('all');
    setBulkAccountStart('');
    setBulkAccountEnd('');
    setBulkAccountTz('Asia/Shanghai');
    setBulkAccountMedia([]);
    setError(null);
  };

  const handleClose = () => {
    if (busy) return;
    resetAll();
    onClose();
  };

  const runInitialResolve = async () => {
    setError(null);
    if (lines.length === 0) {
      setError(t('add.emptyLines'));
      return;
    }
    if (lines.length > 100) {
      setError(t('add.overLimit'));
      return;
    }
    setBusy(true);
    try {
      const settings = await api.getSettings();
      const { default_target_subdir: defaultTargetSubdir, output_format: defaultOutputFormat } = settings;
      const checked = await preflight(
        matchDrafts(lines, drafts), resolve, defaultTargetSubdir, defaultOutputFormat
      );
      setDrafts(checked);
      setBulkAccountMedia(accountMedia);
      setBulkTarget(defaultTargetSubdir);
      setBulkFormat(defaultOutputFormat);
      setStep('review');
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const markEdited = () => {
    cancelAutoCheck();
    setError(null);
  };

  const runRecheck = async () => {
    cancelAutoCheck();
    setBusy(true);
    setError(null);
    try {
      setDrafts(await preflight(drafts, resolve));
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const updateRow = (index: number, patch: Parameters<typeof editDraft>[1]) => {
    markEdited();
    setDrafts((prev) => prev.map((r, i) => (i === index ? editDraft(r, patch) : r)));
  };

  const toggleRowMedia = (index: number, kind: MediaKind) => {
    markEdited();
    setDrafts((prev) =>
      prev.map((r, i) => {
        if (i !== index) return r;
        const exists = r.media.includes(kind);
        const next = exists ? r.media.filter((m) => m !== kind) : [...r.media, kind];
        if (next.length === 0) return r;
        return editDraft(r, { media: next });
      })
    );
  };

  const setSiteAuth = (site: SiteKey, useCookie: boolean) => {
    const definition = sites.find((s) => s.key === site);
    markEdited();
    setDrafts((prev) =>
      prev.map((r) => {
        if (r.site !== site || !optionalCookie(definition, r.kind)) {
          return r;
        }
        return editDraft(r, { auth: useCookie ? 'cookie' : 'public' }, true);
      })
    );
  };

  const applyBulkGeneral = () => {
    markEdited();
    setDrafts((prev) =>
      prev.map((r) => {
        return editDraft(r, {
          targetSubdir: bulkTarget,
          outputFormat: r.kind === 'account' ? 'folder' : bulkFormat,
        }, true);
      })
    );
  };

  const applyBulkAccounts = () => {
    markEdited();
    setDrafts((prev) =>
      prev.map((r) => {
        if (r.kind !== 'account' || !r.selectedAccount) return r;
        return editDraft(r, {
          mode: bulkAccountMode,
          start: bulkAccountMode === 'range' ? bulkAccountStart : '',
          end: bulkAccountMode === 'range' ? bulkAccountEnd : '',
          timezone: bulkAccountTz,
          media: [...bulkAccountMedia],
        }, true);
      })
    );
  };

  const reviewStats = useMemo(() => {
    let ready = 0;
    let waiting = 0;
    let paused = 0;
    let invalid = 0;
    for (const r of drafts) {
      if (r.resolved.error) invalid += 1;
      else if (r.resolved.reason === 'credential_required') waiting += 1;
      else if (r.resolved.status === 'paused') paused += 1;
      else ready += 1;
    }
    return { total: drafts.length, ready, waiting, paused, invalid };
  }, [drafts]);

  const authOptions = sites.flatMap((site) => {
    const rows = drafts.filter((r) =>
      !r.resolved.error && r.site === site.key && optionalCookie(site, r.kind)
    );
    return rows.length ? [{ site: site.key, allCookie: rows.every((r) => r.auth === 'cookie') }] : [];
  });

  const selectedAccountCount = useMemo(
    () => drafts.filter((r) => r.kind === 'account' && !r.resolved.error && r.selectedAccount).length,
    [drafts]
  );

  const hasAccountRows = useMemo(
    () => drafts.some((r) => r.kind === 'account' && !r.resolved.error),
    [drafts]
  );

  const dirty = drafts.some((row) => row.dirty);
  const submitCount = drafts.filter((r) => ready(r) || (r.dirty && r.kind)).length;

  // The queue polls for site metadata. Read the latest catalog without restarting
  // the debounce or overlapping a slow preflight on every poll.
  const runAutoCheck = useEffectEvent(async (signal: AbortSignal) => {
    setAutoChecking(true);
    try {
      const checked = await preflight(drafts, (entries) => api.resolve(entries, sites, signal));
      if (!signal.aborted) setDrafts(checked);
    } catch (err) {
      if (!signal.aborted) {
        setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
      }
    } finally {
      if (!signal.aborted) setAutoChecking(false);
    }
  });

  useEffect(() => {
    if (!open || step !== 'review' || !dirty || unconfirmed || busy || error) return;
    autoCheck.schedule((signal) => void runAutoCheck(signal));
    return autoCheck.cancel;
  }, [autoCheck, open, step, dirty, unconfirmed, busy, error, drafts]);

  const submitAll = async () => {
    if (submitCount === 0 || busy) return;
    cancelAutoCheck();
    setBusy(true);
    setError(null);
    try {
      const checked = unconfirmed ? drafts : await preflight(drafts, resolve);
      setDrafts(checked);
      const readyRows = checked.filter(ready);
      if (!unconfirmed && (!readyRows.length || approvalChanged(drafts, checked))) {
        setError(t('add.approvalChanged'));
        return;
      }
      setUnconfirmed(true);
      const resp = await api.submitTasks(readyRows.map(entryFor));
      setUnconfirmed(false);
      setReceiptBatchId(resp.batch_id);
      setReceiptRows(mergeReceipt(checked, resp.results));
      setStep('receipt');
      onSubmitted(resp.batch_id);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const receiptStats = useMemo(() => {
    let queued = 0;
    let paused = 0;
    let failed = 0;
    for (const r of receiptRows) {
      if (r.result.error) failed += 1;
      else if (r.result.status === 'paused') paused += 1;
      else queued += 1;
    }
    return { queued, paused, failed };
  }, [receiptRows]);

  const keepFailedOnly = () => {
    const failed = receiptRows.filter((r) => r.result.error);
    setRawText(failed.map((r) => r.rawUrl).join('\n'));
    setDrafts(failed.map(({ draft, result }) => ({ ...draft, resolved: result })));
    setReceiptRows([]);
    setStep('review');
  };

  return (
    <Modal
      open={open}
      title={t('add.title')}
      wide
      onClose={handleClose}
      footer={
        step === 'paste' ? (
          <>
            <button type="button" className="button" onClick={handleClose} disabled={busy}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => void runInitialResolve()}
              disabled={busy || lines.length === 0 || lines.length > 100}
            >
              {busy ? t('add.resolving') : t('add.resolveBtn')}
            </button>
          </>
        ) : step === 'review' ? (
          <>
            <button
              type="button"
              className="button"
              onClick={() => {
                cancelAutoCheck();
                setStep('paste');
              }}
              disabled={busy || unconfirmed}
            >
              {t('add.backToEdit')}
            </button>
            <button
              type="button"
              className="button"
              onClick={() => void runRecheck()}
              disabled={busy || unconfirmed}
            >
              <RefreshCw size={14} className={busy || autoChecking ? 'spin' : undefined} aria-hidden="true" />
              {t('add.recheckBtn')}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => void submitAll()}
              disabled={busy || submitCount === 0}
            >
              {busy ? t('add.submitting') : unconfirmed ? t('common.retrySubmission') : t('add.submitBtn', { count: submitCount })}
            </button>
          </>
        ) : (
          <>
            {receiptStats.failed > 0 ? (
              <button type="button" className="button" onClick={keepFailedOnly}>
                {t('add.fixFailedOnly')}
              </button>
            ) : null}
            {receiptBatchId ? (
              <button
                type="button"
                className="button"
                onClick={() => {
                  const id = receiptBatchId;
                  handleClose();
                  onViewBatch(id);
                }}
              >
                {t('add.viewBatch')}
              </button>
            ) : null}
            <button type="button" className="primary" onClick={handleClose}>
              {t('add.doneClose')}
            </button>
          </>
        )
      }
    >
      <div className="add-steps" aria-hidden="true">
        <span className={`add-step-pill${step === 'paste' ? ' is-active' : ''}`}>
          {t('add.stepPaste')}
        </span>
        <span className={`add-step-pill${step === 'review' ? ' is-active' : ''}`}>
          {t('add.stepReview')}
        </span>
        <span className={`add-step-pill${step === 'receipt' ? ' is-active' : ''}`}>
          {t('add.stepReceipt')}
        </span>
      </div>

      <ErrorMessage message={error} onDismiss={() => setError(null)} />

      {step === 'paste' ? (
        <div className="field" style={{ marginTop: 6 }}>
          <label htmlFor="add-gallery-urls">{t('add.pasteLabel')}</label>
          <textarea
            id="add-gallery-urls"
            className="add-textarea"
            disabled={busy}
            value={rawText}
            onChange={(e) => {
              setRawText(e.target.value);
              if (error) setError(null);
            }}
            placeholder={visibleSites(sites).flatMap((s) => s.examples).join('\n')}
            spellCheck={false}
          />
          <div className={lines.length > 100 ? 'task-error' : 'muted'}>
            {lines.length > 100
              ? t('add.overLimit')
              : t('add.lineCount', { count: lines.length })}
          </div>
        </div>
      ) : null}

      {step === 'review' ? (
        <fieldset className="add-review" disabled={busy || unconfirmed}>
          <p className="muted" style={{ marginBottom: 12 }}>
            {unconfirmed && !busy
              ? t('common.unknownReceipt')
              : autoChecking || (dirty && !error)
                ? t('add.checking')
                : dirty
                  ? t('add.recheckNeeded')
                  : t('add.reviewSummary', reviewStats)}
          </p>

          <div className="add-bulk-box">
            {authOptions.length > 0 ? (
              <div className="add-check-group">
                <span className="muted">{t('add.bulkSiteAuth')}</span>
                {authOptions.map(({ site, allCookie }) => {
                  return (
                    <label key={site} className="add-check-label">
                      <input
                        type="checkbox"
                        checked={allCookie}
                        onChange={(e) => setSiteAuth(site, e.target.checked)}
                      />
                      <span>{siteName(sites, site)}</span>
                    </label>
                  );
                })}
              </div>
            ) : null}

            <div className="add-bulk-row">
              <label className="add-inline-field">
                <span>{t('add.bulkTarget')}</span>
                <input
                  type="text"
                  value={bulkTarget}
                  onChange={(e) => setBulkTarget(e.target.value)}
                  placeholder={t('add.bulkTargetPlaceholder')}
                />
              </label>
              <label className="add-inline-field">
                <span>{t('add.bulkFormat')}</span>
                <select
                  value={bulkFormat}
                  onChange={(e) => setBulkFormat(e.target.value as OutputFormat)}
                >
                  <option value="folder">{t('format.folder')}</option>
                  <option value="cbz">{t('format.cbz')}</option>
                  <option value="zip">{t('format.zip')}</option>
                </select>
              </label>
              <button type="button" className="button" onClick={applyBulkGeneral}>
                {t('add.applyBulk')}
              </button>
            </div>

            {hasAccountRows ? (
              <div style={{ display: 'grid', gap: 10, paddingTop: 8, borderTop: '1px solid var(--line)' }}>
                <strong style={{ fontSize: 12.5 }}>
                  {t('add.bulkAccountTitle', { count: selectedAccountCount })}
                </strong>
                <div className="add-bulk-row">
                  <label className="add-inline-field">
                    <span>{t('add.rowMode')}</span>
                    <select
                      value={bulkAccountMode}
                      onChange={(e) => setBulkAccountMode(e.target.value as 'all' | 'range')}
                    >
                      <option value="all">{t('mode.all')}</option>
                      <option value="range">{t('mode.range')}</option>
                    </select>
                  </label>
                  <label className="add-inline-field">
                    <span>{t('add.rowTimezone')}</span>
                    <select
                      value={bulkAccountTz}
                      onChange={(e) => setBulkAccountTz(e.target.value)}
                    >
                      {COMMON_TIMEZONES.map((tz) => (
                        <option key={tz} value={tz}>
                          {tz}
                        </option>
                      ))}
                    </select>
                  </label>
                  {bulkAccountMode === 'range' ? (
                    <>
                      <label className="add-inline-field">
                        <span>{t('add.rowStart')}</span>
                        <input
                          type="text"
                          value={bulkAccountStart}
                          onChange={(e) => setBulkAccountStart(e.target.value)}
                          placeholder="2026-08-01"
                        />
                      </label>
                      <label className="add-inline-field">
                        <span>{t('add.rowEnd')}</span>
                        <input
                          type="text"
                          value={bulkAccountEnd}
                          onChange={(e) => setBulkAccountEnd(e.target.value)}
                          placeholder="2026-08-31"
                        />
                      </label>
                    </>
                  ) : null}
                </div>
                <div className="add-bulk-row" style={{ justifyContent: 'space-between' }}>
                  <div className="add-check-group">
                    <span className="muted">{t('add.rowMedia')}</span>
                    {accountMedia.map((m) => (
                      <label key={m} className="add-check-label">
                        <input
                          type="checkbox"
                          checked={bulkAccountMedia.includes(m)}
                          onChange={() =>
                            setBulkAccountMedia((prev) => {
                              const next = prev.includes(m)
                                ? prev.filter((x) => x !== m)
                                : [...prev, m];
                              return next.length > 0 ? next : prev;
                            })
                          }
                        />
                        <span>{t(`media.${m}`)}</span>
                      </label>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="button"
                    onClick={applyBulkAccounts}
                    disabled={selectedAccountCount === 0}
                  >
                    {t('add.applyAccountBulk')}
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="add-rows-list">
            {drafts.map((row, idx) => {
              const isErr = !row.dirty && Boolean(row.resolved.error);
              const isWaiting = !row.dirty && !isErr && row.resolved.reason === 'credential_required';
              const isAccount = row.kind === 'account';
              const site = sites.find((s) => s.key === row.site);
              const checkedAt = row.dirty ? null : row.resolved.last_success_until;

              return (
                <div
                  key={`${row.row}-${row.requestKey}`}
                  className={`add-row-card${isErr ? ' is-error' : isWaiting ? ' is-waiting' : ''}`}
                >
                  <div className="add-row-head">
                    <div className="add-row-head-left">
                      {isAccount && !isErr ? (
                        <input
                          type="checkbox"
                          checked={row.selectedAccount}
                          onChange={(e) => {
                            const selectedAccount = e.target.checked;
                            markEdited();
                            setDrafts((prev) => prev.map((item, i) =>
                              i === idx ? { ...item, selectedAccount } : item
                            ));
                          }}
                          aria-label={t('add.rowNum', { row: row.row })}
                        />
                      ) : null}
                      <span className="tasks-mini-tag">{t('add.rowNum', { row: row.row })}</span>
                      {row.site ? <SiteBadge site={row.site} /> : null}
                      {row.kind ? (
                        <span className="tasks-mini-tag">{t(`kind.${row.kind}`)}</span>
                      ) : null}
                      {row.dirty ? (
                        <span className="status">
                          {autoChecking || !error ? t('add.checkingShort') : t('add.unchecked')}
                        </span>
                      ) : isErr ? (
                        <span className="status status-failed">{t('add.rowError')}</span>
                      ) : isWaiting ? (
                        <span className="status status-cooling">{t('add.rowWaitingAuth')}</span>
                      ) : row.resolved.status === 'paused' ? (
                        <span className="status status-paused">{t('status.paused')}</span>
                      ) : (
                        <span className="status status-completed">{t('add.rowReady')}</span>
                      )}
                    </div>
                    {isWaiting ? (
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => {
                          handleClose();
                          onGoCredentials();
                        }}
                      >
                        <KeyRound size={13} aria-hidden="true" />
                        {t('queue.goCredentials')}
                      </button>
                    ) : null}
                  </div>

                  <div className="add-row-url">{row.rawUrl}</div>

                  {isErr ? (
                    <div className="tasks-row-error">{tCode(row.resolved.error)}</div>
                  ) : null}
                  {row.kind ? (
                    <>
                      {isAccount && !row.dirty && !isErr ? (
                        <div className="muted">
                          {checkedAt
                            ? t('add.rowLastChecked', {
                                time: formatTimestamp(checkedAt, lang),
                              })
                            : t('add.rowNoHistory')}
                        </div>
                      ) : null}

                      <div className="add-row-controls">
                        <label className="add-inline-field">
                          <span>{t('add.rowTarget')}</span>
                          <input
                            type="text"
                            value={row.targetSubdir}
                            onChange={(e) => updateRow(idx, { targetSubdir: e.target.value })}
                            placeholder={t('add.bulkTargetPlaceholder')}
                          />
                        </label>

                        {!isAccount ? (
                          <label className="add-inline-field">
                            <span>{t('add.rowFormat')}</span>
                            <select
                              value={row.outputFormat}
                              onChange={(e) =>
                                updateRow(idx, { outputFormat: e.target.value as OutputFormat })
                              }
                            >
                              <option value="folder">{t('format.folder')}</option>
                              <option value="cbz">{t('format.cbz')}</option>
                              <option value="zip">{t('format.zip')}</option>
                            </select>
                          </label>
                        ) : (
                          <>
                            <label className="add-inline-field">
                              <span>{t('add.rowMode')}</span>
                              <select
                                value={row.mode}
                                onChange={(e) =>
                                  updateRow(idx, { mode: e.target.value as 'all' | 'range' })
                                }
                              >
                                <option value="all">{t('mode.all')}</option>
                                <option value="range">{t('mode.range')}</option>
                              </select>
                            </label>
                            <label className="add-inline-field">
                              <span>{t('add.rowTimezone')}</span>
                              <select
                                value={row.timezone}
                                onChange={(e) => updateRow(idx, { timezone: e.target.value })}
                              >
                                {COMMON_TIMEZONES.map((tz) => (
                                  <option key={tz} value={tz}>
                                    {tz}
                                  </option>
                                ))}
                              </select>
                            </label>
                          </>
                        )}
                      </div>

                      {isAccount && row.mode === 'range' ? (
                        <div style={{ display: 'grid', gap: 6 }}>
                          <div className="add-row-controls">
                            <label className="add-inline-field">
                              <span>{t('add.rowStart')}</span>
                              <input
                                type="text"
                                value={row.start}
                                onChange={(e) => updateRow(idx, { start: e.target.value })}
                                placeholder="2026-08-01 / 2026-08-01T09:00"
                              />
                            </label>
                            <label className="add-inline-field">
                              <span>{t('add.rowEnd')}</span>
                              <input
                                type="text"
                                value={row.end}
                                onChange={(e) => updateRow(idx, { end: e.target.value })}
                                placeholder="2026-08-31 / 2026-08-31T18:00"
                              />
                            </label>
                          </div>
                          <span className="muted">{t('add.rangeHint')}</span>
                        </div>
                      ) : null}

                      <div className="add-check-group">
                        {site?.cookie_domains.length ? (
                          <label className="add-check-label">
                            <input
                              type="checkbox"
                              checked={row.auth === 'cookie'}
                              disabled={!optionalCookie(site, row.kind)}
                              onChange={(e) =>
                                updateRow(idx, { auth: e.target.checked ? 'cookie' : 'public' })
                              }
                            />
                            <span>{t('add.rowUseCookie')}</span>
                          </label>
                        ) : null}
                        {isAccount
                          ? site?.media.map((m) => (
                              <label key={m} className="add-check-label">
                                <input
                                  type="checkbox"
                                  checked={row.media.includes(m)}
                                  onChange={() => toggleRowMedia(idx, m)}
                                />
                                <span>{t(`media.${m}`)}</span>
                              </label>
                            ))
                          : null}
                      </div>
                    </>
                  ) : null}
                </div>
              );
            })}
          </div>
        </fieldset>
      ) : null}

      {step === 'receipt' ? (
        <div>
          <div className="dl-banner dl-banner-info" style={{ marginBottom: 14 }}>
            <div className="dl-banner-content">
              <CheckCircle2 size={18} aria-hidden="true" />
              <span>{t('add.receiptSummary', receiptStats)}</span>
            </div>
          </div>
          <div className="add-rows-list">
            {receiptRows.map(({ rawUrl, result }) => {
              const isErr = Boolean(result.error);
              const isPaused = !isErr && result.status === 'paused';
              return (
                <div
                  key={`${result.row}-${result.task_id ?? 'err'}`}
                  className={`add-row-card${isErr ? ' is-error' : isPaused ? ' is-waiting' : ''}`}
                >
                  <div className="add-row-head">
                    <div className="add-row-head-left">
                      <span className="tasks-mini-tag">{t('add.rowNum', { row: result.row })}</span>
                      {result.site ? <SiteBadge site={result.site} /> : null}
                      {isErr ? (
                        <span className="status status-failed">{t('add.receiptFailed')}</span>
                      ) : result.replayed ? (
                        <span className="status">{t('add.receiptReplayed')}</span>
                      ) : isPaused ? (
                        <span className="status status-paused">{t('add.receiptPaused')}</span>
                      ) : (
                        <span className="status status-completed">{t('add.receiptCreated')}</span>
                      )}
                      {result.task_id ? (
                        <code style={{ fontSize: 11.5 }}>{result.task_id.slice(0, 12)}</code>
                      ) : null}
                    </div>
                  </div>
                  <div className="add-row-url">{rawUrl}</div>
                  {isErr ? (
                    <div className="tasks-row-error">{tCode(result.error)}</div>
                  ) : result.reason ? (
                    <div className="muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <AlertTriangle size={13} aria-hidden="true" />
                      {tCode(result.reason)}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
