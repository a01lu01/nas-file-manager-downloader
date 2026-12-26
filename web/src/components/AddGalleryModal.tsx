import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, KeyRound, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { useI18n } from '../i18n';
import type {
  AccountSource,
  AuthMode,
  MediaKind,
  OutputFormat,
  SiteKey,
  SubmitRowResult,
  TaskEntryInput,
  TaskMode,
} from '../types';
import { formatTimestamp, generateRequestKey } from '../utils/format';
import { ErrorMessage, SiteBadge } from './Controls';
import { Modal } from './Modal';

interface AddGalleryModalProps {
  open: boolean;
  defaultOutputFormat: OutputFormat;
  defaultTargetSubdir: string;
  accounts: AccountSource[];
  onClose: () => void;
  onSubmitted: (batchId: string | null) => void;
  onGoCredentials: () => void;
  onViewBatch: (batchId: string) => void;
}

type Step = 'paste' | 'review' | 'receipt';

interface DraftRow {
  row: number;
  rawUrl: string;
  requestKey: string;
  resolved: SubmitRowResult;
  auth: AuthMode;
  mode: Exclude<TaskMode, 'incremental'>;
  start: string;
  end: string;
  timezone: string;
  media: MediaKind[];
  targetSubdir: string;
  outputFormat: OutputFormat;
  selectedAccount: boolean;
}

const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Tokyo',
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
];

const ALL_MEDIA: MediaKind[] = ['photo', 'animated_gif', 'video'];

function toEntryPayload(row: DraftRow, includeRequestKey: boolean): TaskEntryInput {
  const payload: TaskEntryInput = {
    url: row.rawUrl,
  };
  if (includeRequestKey) {
    payload.request_key = row.requestKey;
  }
  const isAccount = row.resolved.kind === 'account';
  payload.auth = isAccount ? 'cookie' : row.auth;
  if (row.targetSubdir.trim() !== '') {
    payload.target_subdir = row.targetSubdir.trim();
  }
  if (!isAccount) {
    payload.output_format = row.outputFormat;
  } else {
    payload.mode = row.mode;
    payload.timezone = row.timezone || 'Asia/Shanghai';
    payload.media = row.media.length > 0 ? row.media : ['photo', 'animated_gif', 'video'];
    if (row.mode === 'range') {
      payload.start = row.start.trim() || undefined;
      payload.end = row.end.trim() || undefined;
    }
  }
  return payload;
}

export function AddGalleryModal({
  open,
  defaultOutputFormat,
  defaultTargetSubdir,
  accounts,
  onClose,
  onSubmitted,
  onGoCredentials,
  onViewBatch,
}: AddGalleryModalProps) {
  const { lang, t, tCode } = useI18n();
  const [step, setStep] = useState<Step>('paste');
  const [rawText, setRawText] = useState('');
  const [drafts, setDrafts] = useState<DraftRow[]>([]);
  const [receiptBatchId, setReceiptBatchId] = useState<string | null>(null);
  const [receiptRows, setReceiptRows] = useState<Array<{ rawUrl: string; result: SubmitRowResult }>>(
    []
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Bulk controls
  const [bulkTarget, setBulkTarget] = useState(defaultTargetSubdir);
  const [bulkFormat, setBulkFormat] = useState<OutputFormat>(defaultOutputFormat);
  const [bulkAccountMode, setBulkAccountMode] = useState<'all' | 'range'>('all');
  const [bulkAccountStart, setBulkAccountStart] = useState('');
  const [bulkAccountEnd, setBulkAccountEnd] = useState('');
  const [bulkAccountTz, setBulkAccountTz] = useState('Asia/Shanghai');
  const [bulkAccountMedia, setBulkAccountMedia] = useState<MediaKind[]>([
    'photo',
    'animated_gif',
    'video',
  ]);

  const lines = useMemo(
    () =>
      rawText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    [rawText]
  );

  const accountByHandle = useMemo(() => {
    const map = new Map<string, AccountSource>();
    for (const acc of accounts) {
      map.set(acc.handle.toLowerCase(), acc);
    }
    return map;
  }, [accounts]);

  const resetAll = () => {
    setStep('paste');
    setRawText('');
    setDrafts([]);
    setReceiptBatchId(null);
    setReceiptRows([]);
    setError(null);
    setBulkTarget(defaultTargetSubdir);
    setBulkFormat(defaultOutputFormat);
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
      const resp = await api.resolve(lines.map((url) => ({ url })));
      const next: DraftRow[] = resp.results.map((res, idx) => {
        const isAccount = res.kind === 'account';
        return {
          row: res.row,
          rawUrl: lines[idx] ?? '',
          requestKey: generateRequestKey('gallery'),
          resolved: res,
          auth: res.auth ?? (isAccount ? 'cookie' : 'public'),
          mode: res.mode === 'range' ? 'range' : 'all',
          start: '',
          end: '',
          timezone: 'Asia/Shanghai',
          media: res.media ?? (res.site === 'x' ? ['photo', 'animated_gif', 'video'] : ['photo']),
          targetSubdir: res.target ?? defaultTargetSubdir,
          outputFormat: res.output ?? defaultOutputFormat,
          selectedAccount: isAccount && !res.error,
        };
      });
      setDrafts(next);
      setStep('review');
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const runRecheck = async () => {
    setBusy(true);
    setError(null);
    try {
      const resp = await api.resolve(drafts.map((row) => toEntryPayload(row, false)));
      setDrafts((prev) =>
        prev.map((row, idx) => ({
          ...row,
          resolved: resp.results[idx] ?? row.resolved,
        }))
      );
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const updateRow = (index: number, patch: Partial<DraftRow>) => {
    setDrafts((prev) => prev.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  };

  const toggleRowMedia = (index: number, kind: MediaKind) => {
    setDrafts((prev) =>
      prev.map((r, i) => {
        if (i !== index) return r;
        const exists = r.media.includes(kind);
        const next = exists ? r.media.filter((m) => m !== kind) : [...r.media, kind];
        if (next.length === 0) return r;
        return { ...r, media: next };
      })
    );
  };

  const setSiteAuth = (site: SiteKey, useCookie: boolean) => {
    setDrafts((prev) =>
      prev.map((r) => {
        if (r.resolved.site !== site || r.resolved.kind === 'account' || r.resolved.error) {
          return r;
        }
        return { ...r, auth: useCookie ? 'cookie' : 'public' };
      })
    );
  };

  const applyBulkGeneral = () => {
    setDrafts((prev) =>
      prev.map((r) => {
        if (r.resolved.error) return r;
        return {
          ...r,
          targetSubdir: bulkTarget,
          outputFormat: r.resolved.kind === 'account' ? 'folder' : bulkFormat,
        };
      })
    );
  };

  const applyBulkAccounts = () => {
    setDrafts((prev) =>
      prev.map((r) => {
        if (r.resolved.kind !== 'account' || !r.selectedAccount) return r;
        return {
          ...r,
          mode: bulkAccountMode,
          start: bulkAccountMode === 'range' ? bulkAccountStart : '',
          end: bulkAccountMode === 'range' ? bulkAccountEnd : '',
          timezone: bulkAccountTz,
          media: bulkAccountMedia.length > 0 ? [...bulkAccountMedia] : ['photo'],
        };
      })
    );
  };

  const reviewStats = useMemo(() => {
    let ready = 0;
    let waiting = 0;
    let invalid = 0;
    for (const r of drafts) {
      if (r.resolved.error) invalid += 1;
      else if (r.resolved.reason === 'credential_required') waiting += 1;
      else ready += 1;
    }
    return { total: drafts.length, ready, waiting, invalid };
  }, [drafts]);

  const nonAccountSites = useMemo(() => {
    const sites = new Set<SiteKey>();
    for (const r of drafts) {
      if (!r.resolved.error && r.resolved.site && r.resolved.kind !== 'account') {
        sites.add(r.resolved.site);
      }
    }
    return Array.from(sites);
  }, [drafts]);

  const selectedAccountCount = useMemo(
    () => drafts.filter((r) => r.resolved.kind === 'account' && r.selectedAccount).length,
    [drafts]
  );

  const hasAccountRows = useMemo(
    () => drafts.some((r) => r.resolved.kind === 'account' && !r.resolved.error),
    [drafts]
  );

  const submittableCount = drafts.length;

  const submitAll = async () => {
    if (drafts.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const resp = await api.submitTasks(drafts.map((row) => toEntryPayload(row, true)));
      setReceiptBatchId(resp.batch_id);
      setReceiptRows(
        resp.results.map((result, idx) => ({
          rawUrl: drafts[idx]?.rawUrl ?? '',
          result,
        }))
      );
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
    const failedUrls = receiptRows
      .filter((r) => Boolean(r.result.error))
      .map((r) => r.rawUrl)
      .filter(Boolean);
    setRawText(failedUrls.join('\n'));
    setDrafts([]);
    setReceiptRows([]);
    setStep('paste');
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
              onClick={() => setStep('paste')}
              disabled={busy}
            >
              {t('add.backToEdit')}
            </button>
            <button
              type="button"
              className="button"
              onClick={() => void runRecheck()}
              disabled={busy}
            >
              <RefreshCw size={14} className={busy ? 'spin' : undefined} aria-hidden="true" />
              {t('add.recheckBtn')}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => void submitAll()}
              disabled={busy || submittableCount === 0}
            >
              {busy ? t('add.submitting') : t('add.submitBtn', { count: submittableCount })}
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
            value={rawText}
            onChange={(e) => {
              setRawText(e.target.value);
              if (error) setError(null);
            }}
            placeholder={t('add.pastePlaceholder')}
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
        <div>
          <p className="muted" style={{ marginBottom: 12 }}>
            {t('add.reviewSummary', reviewStats)}
          </p>

          <div className="add-bulk-box">
            {nonAccountSites.length > 0 ? (
              <div className="add-check-group">
                <span className="muted">{t('add.bulkSiteAuth')}</span>
                {nonAccountSites.map((site) => {
                  const rowsForSite = drafts.filter(
                    (r) => !r.resolved.error && r.resolved.site === site && r.resolved.kind !== 'account'
                  );
                  const allCookie = rowsForSite.every((r) => r.auth === 'cookie');
                  return (
                    <label key={site} className="add-check-label">
                      <input
                        type="checkbox"
                        checked={allCookie}
                        onChange={(e) => setSiteAuth(site, e.target.checked)}
                      />
                      <span>{t(`site.${site}`)}</span>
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
                    {ALL_MEDIA.map((m) => (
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
              const isErr = Boolean(row.resolved.error);
              const isWaiting = !isErr && row.resolved.reason === 'credential_required';
              const isAccount = row.resolved.kind === 'account';
              const matchedAcc = row.resolved.handle
                ? accountByHandle.get(row.resolved.handle.toLowerCase())
                : undefined;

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
                          onChange={(e) => updateRow(idx, { selectedAccount: e.target.checked })}
                          aria-label={t('add.rowNum', { row: row.row })}
                        />
                      ) : null}
                      <span className="tasks-mini-tag">{t('add.rowNum', { row: row.row })}</span>
                      {row.resolved.site ? <SiteBadge site={row.resolved.site} /> : null}
                      {row.resolved.kind ? (
                        <span className="tasks-mini-tag">{t(`kind.${row.resolved.kind}`)}</span>
                      ) : null}
                      {isErr ? (
                        <span className="status status-failed">{t('add.rowError')}</span>
                      ) : isWaiting ? (
                        <span className="status status-cooling">{t('add.rowWaitingAuth')}</span>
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
                  ) : (
                    <>
                      {isAccount ? (
                        <div className="muted">
                          {matchedAcc?.last_success_until
                            ? t('add.rowLastChecked', {
                                time: formatTimestamp(matchedAcc.last_success_until, lang),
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
                        <label className="add-check-label">
                          <input
                            type="checkbox"
                            checked={isAccount || row.auth === 'cookie'}
                            disabled={isAccount}
                            onChange={(e) =>
                              updateRow(idx, { auth: e.target.checked ? 'cookie' : 'public' })
                            }
                          />
                          <span>{t('add.rowUseCookie')}</span>
                        </label>
                        {isAccount
                          ? ALL_MEDIA.map((m) => (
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
                  )}
                </div>
              );
            })}
          </div>
        </div>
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
