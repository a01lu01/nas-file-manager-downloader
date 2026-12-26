import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CalendarRange,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import { ConfirmModal } from '../components/ConfirmModal';
import {
  Empty,
  ErrorMessage,
  NoticeBanner,
  SiteBadge,
  StatusBadge,
} from '../components/Controls';
import { Modal } from '../components/Modal';
import { useI18n } from '../i18n';
import type {
  AccountSource,
  SiteKey,
  TaskStatus,
  TaskSummary,
} from '../types';
import {
  formatShortTime,
  formatTimestamp,
  generateRequestKey,
  summarizeCounts,
  taskDisplayTitle,
} from '../utils/format';
import { useForegroundPolling } from '../utils/polling';

type HistoryTab = 'tasks' | 'accounts';

interface HistoryPageProps {
  initialBatchId?: string | null;
  galleryEnabled: boolean;
  onClearInitialBatch: () => void;
  onOpenDetail: (taskId: string) => void;
  onAccountsLoaded?: (accounts: AccountSource[]) => void;
}

const ALL_STATUSES: TaskStatus[] = [
  'running',
  'pending',
  'cooling_down',
  'paused',
  'completed',
  'failed',
  'cancelled',
];

const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'Asia/Hong_Kong',
  'Asia/Tokyo',
  'UTC',
  'America/Los_Angeles',
  'America/New_York',
  'Europe/London',
];

export function HistoryPage({
  initialBatchId,
  galleryEnabled,
  onClearInitialBatch,
  onOpenDetail,
  onAccountsLoaded,
}: HistoryPageProps) {
  const { lang, t, tCode } = useI18n();
  const [tab, setTab] = useState<HistoryTab>('tasks');

  // Task filters & pagination
  const [keyword, setKeyword] = useState('');
  const [batchId, setBatchId] = useState(initialBatchId ?? '');
  const [site, setSite] = useState<SiteKey | ''>('');
  const [status, setStatus] = useState<TaskStatus | ''>('');
  const [sinceDate, setSinceDate] = useState('');
  const [untilDate, setUntilDate] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [accounts, setAccounts] = useState<AccountSource[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Task delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<TaskSummary | null>(null);

  // Account actions
  const [selectedAccounts, setSelectedAccounts] = useState<Set<number>>(new Set());
  const [updateConfirmIds, setUpdateConfirmIds] = useState<number[] | null>(null);
  const [resetTarget, setResetTarget] = useState<AccountSource | null>(null);
  const [rangeTarget, setRangeTarget] = useState<AccountSource | null>(null);
  const [rangeStart, setRangeStart] = useState('');
  const [rangeEnd, setRangeEnd] = useState('');
  const [rangeTz, setRangeTz] = useState('Asia/Shanghai');

  useEffect(() => {
    if (initialBatchId) {
      setBatchId(initialBatchId);
      setTab('tasks');
      setPage(1);
      onClearInitialBatch();
    }
  }, [initialBatchId, onClearInitialBatch]);

  const fetchTasks = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const since = sinceDate ? Math.floor(new Date(`${sinceDate}T00:00:00`).getTime() / 1000) : undefined;
        const until = untilDate
          ? Math.floor(new Date(`${untilDate}T00:00:00`).getTime() / 1000) + 86400
          : undefined;
        const resp = await api.listTasks({
          keyword: keyword.trim() || undefined,
          batch_id: batchId.trim() || undefined,
          site: site || undefined,
          status: status || undefined,
          since: since && Number.isFinite(since) ? since : undefined,
          until: until && Number.isFinite(until) ? until : undefined,
          offset: (page - 1) * pageSize,
          limit: pageSize,
        });
        setTasks(resp.items);
        setTotal(resp.total);
      } catch (err) {
        if (!silent) {
          setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [batchId, keyword, page, pageSize, sinceDate, site, status, tCode, untilDate]
  );

  const fetchAccounts = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const list = await api.listAccounts();
        setAccounts(list);
        onAccountsLoaded?.(list);
        setSelectedAccounts((prev) => {
          if (prev.size === 0) return prev;
          const valid = new Set(list.map((a) => a.id));
          return new Set(Array.from(prev).filter((id) => valid.has(id)));
        });
      } catch (err) {
        if (!silent) {
          setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [onAccountsLoaded, tCode]
  );

  useEffect(() => {
    if (tab === 'tasks') {
      void fetchTasks(false);
    } else {
      void fetchAccounts(false);
    }
  }, [tab, fetchTasks, fetchAccounts]);

  useForegroundPolling(
    () => (tab === 'tasks' ? fetchTasks(true) : fetchAccounts(true)),
    30000,
    true
  );

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const startIdx = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const endIdx = Math.min(total, page * pageSize);

  const resetFilters = () => {
    setKeyword('');
    setBatchId('');
    setSite('');
    setStatus('');
    setSinceDate('');
    setUntilDate('');
    setPage(1);
  };

  const handleRetryTask = async (taskId: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.taskAction(taskId, 'retry');
      await fetchTasks(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteTask = async () => {
    if (!deleteTarget || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.deleteTask(deleteTarget.id);
      setDeleteTarget(null);
      setNotice(t('history.deletedNotice'));
      await fetchTasks(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const eligibleSelectedIds = useMemo(
    () =>
      accounts
        .filter((a) => selectedAccounts.has(a.id) && a.last_success_until !== null)
        .map((a) => a.id),
    [accounts, selectedAccounts]
  );

  const handleCheckUpdates = async () => {
    if (!updateConfirmIds || updateConfirmIds.length === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      const resp = await api.submitTasks(
        updateConfirmIds.map((account_id) => ({
          request_key: generateRequestKey(`inc-${account_id}`),
          account_id,
          mode: 'incremental',
        }))
      );
      const ok = resp.results.filter((r) => !r.error).length;
      const fail = resp.results.length - ok;
      setNotice(t('accounts.updateSubmitted', { ok, fail }));
      setUpdateConfirmIds(null);
      setSelectedAccounts(new Set());
      await fetchAccounts(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const handleRangeSubmit = async () => {
    if (!rangeTarget || busy) return;
    if (!rangeStart.trim() || !rangeEnd.trim()) {
      setError(tCode('invalid_range'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const resp = await api.submitTasks([
        {
          request_key: generateRequestKey(`rng-${rangeTarget.id}`),
          url: `https://x.com/${rangeTarget.handle}/media`,
          mode: 'range',
          start: rangeStart.trim(),
          end: rangeEnd.trim(),
          timezone: rangeTz,
          auth: 'cookie',
          media: rangeTarget.media,
          target_subdir: rangeTarget.target || undefined,
        },
      ]);
      const row = resp.results[0];
      if (row?.error) {
        setError(tCode(row.error));
      } else {
        setNotice(t('accounts.updateSubmitted', { ok: 1, fail: 0 }));
        setRangeTarget(null);
        setRangeStart('');
        setRangeEnd('');
        await fetchAccounts(true);
      }
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const handleContinueUnfinished = async (acc: AccountSource) => {
    if (!acc.unfinished_task_id || busy) return;
    setBusy(true);
    setError(null);
    try {
      const detail = await api.getTask(acc.unfinished_task_id, 0, 1);
      if (detail.status === 'paused') {
        await api.taskAction(detail.id, 'resume');
        setNotice(t('accounts.continuedNotice', { handle: acc.handle }));
      } else if (detail.status === 'failed' || detail.status === 'cooling_down') {
        await api.taskAction(detail.id, 'retry');
        setNotice(t('accounts.continuedNotice', { handle: acc.handle }));
      } else {
        onOpenDetail(detail.id);
      }
      await fetchAccounts(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  const handleResetAccount = async () => {
    if (!resetTarget || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.resetAccount(resetTarget.id);
      setNotice(t('accounts.resetDone', { handle: resetTarget.handle }));
      setResetTarget(null);
      await fetchAccounts(true);
    } catch (err) {
      setError(err instanceof ApiError ? tCode(err.code) : tCode('network_error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="tasks-page">
      <div className="page-heading">
        <h1>{t('history.title')}</h1>
        <button
          type="button"
          className="button"
          onClick={() => void (tab === 'tasks' ? fetchTasks(false) : fetchAccounts(false))}
          disabled={loading}
        >
          <RefreshCw size={14} className={loading ? 'spin' : undefined} aria-hidden="true" />
          {t('common.refresh')}
        </button>
      </div>

      <ErrorMessage message={error} onDismiss={() => setError(null)} />
      <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />

      <div className="tasks-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'tasks'}
          className={`tasks-tab${tab === 'tasks' ? ' active' : ''}`}
          onClick={() => setTab('tasks')}
        >
          {t('history.tabTasks')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'accounts'}
          className={`tasks-tab${tab === 'accounts' ? ' active' : ''}`}
          onClick={() => setTab('accounts')}
        >
          {t('history.tabAccounts')}
          <span className="tasks-tab-pill">{accounts.length}</span>
        </button>
      </div>

      {tab === 'tasks' ? (
        <section className="tasks-card">
          <div className="tasks-toolbar">
            <label className="tasks-filter-field is-search">
              <span>{t('history.filterSearch')}</span>
              <div className="tasks-search-box">
                <Search size={14} aria-hidden="true" />
                <input
                  type="text"
                  value={keyword}
                  onChange={(e) => {
                    setKeyword(e.target.value);
                    setPage(1);
                  }}
                  placeholder={t('history.filterSearchPlaceholder')}
                />
                {keyword ? (
                  <button
                    type="button"
                    className="icon-button tasks-search-clear"
                    onClick={() => {
                      setKeyword('');
                      setPage(1);
                    }}
                    aria-label={t('common.clearSelection')}
                  >
                    <X size={13} />
                  </button>
                ) : null}
              </div>
            </label>

            <label className="tasks-filter-field">
              <span>{t('history.filterBatch')}</span>
              <input
                type="text"
                value={batchId}
                onChange={(e) => {
                  setBatchId(e.target.value);
                  setPage(1);
                }}
                placeholder={t('history.filterBatchPlaceholder')}
                style={{
                  height: 36,
                  padding: '5px 9px',
                  border: '1px solid var(--line)',
                  borderRadius: 7,
                  background: 'transparent',
                  color: 'inherit',
                }}
              />
            </label>

            <label className="tasks-filter-field">
              <span>{t('history.filterSite')}</span>
              <select
                value={site}
                onChange={(e) => {
                  setSite(e.target.value as SiteKey | '');
                  setPage(1);
                }}
              >
                <option value="">{t('common.all')}</option>
                <option value="artstation">{t('site.artstation')}</option>
                <option value="x">{t('site.x')}</option>
              </select>
            </label>

            <label className="tasks-filter-field">
              <span>{t('history.filterStatus')}</span>
              <select
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value as TaskStatus | '');
                  setPage(1);
                }}
              >
                <option value="">{t('common.all')}</option>
                {ALL_STATUSES.map((st) => (
                  <option key={st} value={st}>
                    {t(`status.${st}`)}
                  </option>
                ))}
              </select>
            </label>

            <label className="tasks-filter-field is-date">
              <span>{t('history.filterSince')}</span>
              <input
                type="date"
                value={sinceDate}
                onChange={(e) => {
                  setSinceDate(e.target.value);
                  setPage(1);
                }}
              />
            </label>

            <label className="tasks-filter-field is-date">
              <span>{t('history.filterUntil')}</span>
              <input
                type="date"
                value={untilDate}
                onChange={(e) => {
                  setUntilDate(e.target.value);
                  setPage(1);
                }}
              />
            </label>

            <div className="tasks-toolbar-actions">
              <button type="button" className="button" onClick={resetFilters}>
                {t('history.resetFilters')}
              </button>
            </div>
          </div>

          {tasks.length === 0 ? (
            <Empty title={t('history.emptyTasks')} />
          ) : (
            <div className="tasks-table-wrap">
              <table className="tasks-table">
                <thead>
                  <tr>
                    <th>{t('queue.colTarget')}</th>
                    <th>{t('queue.colStatus')}</th>
                    <th>{t('queue.colProgress')}</th>
                    <th>{t('queue.colSave')}</th>
                    <th>{t('queue.colTime')}</th>
                    <th className="tasks-col-center">{t('queue.colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {tasks.map((task) => {
                    const c = summarizeCounts(task.counts);
                    const isTerminal =
                      task.status === 'completed' ||
                      task.status === 'failed' ||
                      task.status === 'cancelled';
                    return (
                      <tr
                        key={task.id}
                        className={task.status === 'failed' ? 'is-attention-row' : undefined}
                      >
                        <td data-label={t('queue.colTarget')}>
                          <div className="tasks-path-cell">
                            <div className="tasks-tag-row">
                              <SiteBadge site={task.site} />
                              <span className="tasks-mini-tag">{t(`kind.${task.kind}`)}</span>
                              {task.kind === 'account' ? (
                                <span className="tasks-mini-tag">{t(`mode.${task.mode}`)}</span>
                              ) : null}
                            </div>
                            <div className="tasks-path-main">{taskDisplayTitle(task)}</div>
                            <div className="tasks-path-sub">
                              <code>{task.id.slice(0, 12)}</code>
                            </div>
                            {task.reason ? (
                              <div className="tasks-row-error">{tCode(task.reason)}</div>
                            ) : null}
                          </div>
                        </td>
                        <td data-label={t('queue.colStatus')}>
                          <StatusBadge status={task.status} />
                        </td>
                        <td data-label={t('queue.colProgress')}>
                          {task.kind === 'account' ? (
                            <span className="dl-progress-text">
                              {task.status === 'completed' && c.saved === 0 && c.failed === 0
                                ? t('queue.progressNoNew')
                                : `${t('queue.progressAccount', {
                                    pages: task.pages,
                                    saved: c.saved,
                                    existing: c.existing,
                                  })}${c.failed > 0 ? t('queue.progressFailedSuffix', { failed: c.failed }) : ''}`}
                            </span>
                          ) : (
                            <span className="dl-progress-text">
                              {c.total > 0
                                ? t('queue.progressGallery', { saved: c.done, total: c.total })
                                : t('queue.progressGalleryUnknown', { done: c.done })}
                            </span>
                          )}
                        </td>
                        <td data-label={t('queue.colSave')}>
                          <div className="tasks-path-sub">
                            <code>galleries/{task.target || ''}</code>
                          </div>
                          <span className="muted">{t(`format.${task.output}`)}</span>
                        </td>
                        <td data-label={t('queue.colTime')} className="tasks-time-cell">
                          {formatShortTime(task.created, lang)}
                        </td>
                        <td data-label={t('queue.colActions')} className="tasks-actions-cell">
                          <div className="dl-row-actions">
                            {task.status === 'failed' || task.status === 'cancelled' ? (
                              <button
                                type="button"
                                className="button"
                                disabled={busy || !galleryEnabled}
                                onClick={() => void handleRetryTask(task.id)}
                              >
                                <RotateCcw size={13} />
                                {t('queue.actionRetry')}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="button"
                              onClick={() => onOpenDetail(task.id)}
                            >
                              {t('queue.actionDetail')}
                            </button>
                            {isTerminal ? (
                              <button
                                type="button"
                                className="button danger-text"
                                disabled={busy}
                                onClick={() => setDeleteTarget(task)}
                              >
                                <Trash2 size={13} />
                                {t('queue.actionDelete')}
                              </button>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="tasks-pagination">
            <div className="tasks-pagination-info">
              {t('history.paginationInfo', { start: startIdx, end: endIdx, total })}
            </div>
            <div className="tasks-pagination-controls">
              <label className="tasks-pagesize-label">
                <span>{t('history.pageSize')}</span>
                <select
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value));
                    setPage(1);
                  }}
                >
                  <option value={10}>10</option>
                  <option value={20}>20</option>
                  <option value={50}>50</option>
                </select>
              </label>
              <div className="tasks-page-buttons">
                <button
                  type="button"
                  className="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  {t('history.prevPage')}
                </button>
                <span className="tasks-page-indicator">
                  {page} / {totalPages}
                </span>
                <button
                  type="button"
                  className="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  {t('history.nextPage')}
                </button>
              </div>
            </div>
          </div>
        </section>
      ) : (
        <section className="tasks-card">
          {selectedAccounts.size > 0 ? (
            <div className="dl-batch-bar">
              <div className="dl-batch-bar-left">
                <strong>{t('common.selectedCount', { count: selectedAccounts.size })}</strong>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => setSelectedAccounts(new Set())}
                >
                  {t('common.clearSelection')}
                </button>
              </div>
              <div className="dl-batch-bar-actions">
                <button
                  type="button"
                  className="primary"
                  disabled={busy || !galleryEnabled || eligibleSelectedIds.length === 0}
                  onClick={() => setUpdateConfirmIds(eligibleSelectedIds)}
                >
                  <RefreshCw size={13} />
                  {t('accounts.batchCheckUpdates', { count: eligibleSelectedIds.length })}
                </button>
              </div>
            </div>
          ) : null}

          {accounts.length === 0 ? (
            <Empty title={t('accounts.empty')} hint={t('accounts.emptyHint')} />
          ) : (
            <div className="tasks-table-wrap">
              <table className="tasks-table">
                <thead>
                  <tr>
                    <th className="dl-checkbox-cell">
                      <input
                        type="checkbox"
                        checked={accounts.length > 0 && selectedAccounts.size === accounts.length}
                        onChange={() =>
                          setSelectedAccounts((prev) =>
                            prev.size === accounts.length
                              ? new Set()
                              : new Set(accounts.map((a) => a.id))
                          )
                        }
                        aria-label={t('common.selectAll')}
                      />
                    </th>
                    <th>{t('accounts.colAccount')}</th>
                    <th>{t('accounts.colTarget')}</th>
                    <th>{t('accounts.colLastCheck')}</th>
                    <th>{t('accounts.colLatestCounts')}</th>
                    <th>{t('accounts.colUnfinished')}</th>
                    <th className="tasks-col-center">{t('accounts.colActions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((acc) => (
                    <tr key={acc.id}>
                      <td className="dl-checkbox-cell">
                        <input
                          type="checkbox"
                          checked={selectedAccounts.has(acc.id)}
                          onChange={() =>
                            setSelectedAccounts((prev) => {
                              const next = new Set(prev);
                              if (next.has(acc.id)) next.delete(acc.id);
                              else next.add(acc.id);
                              return next;
                            })
                          }
                          aria-label={`@${acc.handle}`}
                        />
                      </td>
                      <td data-label={t('accounts.colAccount')}>
                        <div className="tasks-path-main">@{acc.handle}</div>
                        <div className="tasks-path-sub">
                          <code>ID: {acc.author}</code>
                        </div>
                      </td>
                      <td data-label={t('accounts.colTarget')}>
                        <div className="tasks-path-sub">
                          <code>galleries/{acc.target || ''}</code>
                        </div>
                        <div className="tasks-tag-row" style={{ marginTop: 4 }}>
                          {acc.media.map((m) => (
                            <span key={m} className="tasks-mini-tag">
                              {t(`media.${m}`)}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td data-label={t('accounts.colLastCheck')} className="tasks-time-cell">
                        {acc.last_success_until
                          ? formatTimestamp(acc.last_success_until, lang)
                          : t('accounts.neverChecked')}
                      </td>
                      <td data-label={t('accounts.colLatestCounts')} className="tasks-num-cell">
                        {t('accounts.countsSummary', acc.latest_counts)}
                      </td>
                      <td data-label={t('accounts.colUnfinished')} className="tasks-num-cell">
                        {acc.unfinished}
                      </td>
                      <td data-label={t('accounts.colActions')} className="tasks-actions-cell">
                        <div className="dl-row-actions">
                          {acc.unfinished > 0 && acc.unfinished_task_id ? (
                            <button
                              type="button"
                              className="button"
                              disabled={busy || !galleryEnabled}
                              onClick={() => void handleContinueUnfinished(acc)}
                            >
                              <Play size={13} />
                              {t('accounts.actionContinue')}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="primary"
                            disabled={busy || !galleryEnabled}
                            onClick={() => {
                              if (acc.last_success_until === null) {
                                setError(t('accounts.needFullScan'));
                                return;
                              }
                              setUpdateConfirmIds([acc.id]);
                            }}
                          >
                            <RefreshCw size={13} />
                            {t('accounts.actionCheckUpdate')}
                          </button>
                          <button
                            type="button"
                            className="button"
                            disabled={busy || !galleryEnabled}
                            onClick={() => {
                              setRangeTarget(acc);
                              setRangeStart('');
                              setRangeEnd('');
                            }}
                          >
                            <CalendarRange size={13} />
                            {t('accounts.actionRange')}
                          </button>
                          <button
                            type="button"
                            className="button danger-text"
                            disabled={busy || acc.unfinished > 0}
                            onClick={() => setResetTarget(acc)}
                          >
                            {t('accounts.actionReset')}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <ConfirmModal
        open={deleteTarget !== null}
        title={t('history.deleteConfirmTitle')}
        description={t('history.deleteConfirmDesc')}
        confirmLabel={t('common.delete')}
        danger
        busy={busy}
        onConfirm={() => void handleDeleteTask()}
        onClose={() => setDeleteTarget(null)}
      />

      <ConfirmModal
        open={updateConfirmIds !== null}
        title={t('accounts.updateConfirmTitle')}
        description={t('accounts.updateConfirmDesc', { count: updateConfirmIds?.length ?? 0 })}
        busy={busy}
        onConfirm={() => void handleCheckUpdates()}
        onClose={() => setUpdateConfirmIds(null)}
      />

      <ConfirmModal
        open={resetTarget !== null}
        title={t('accounts.resetConfirmTitle')}
        description={t('accounts.resetConfirmDesc', { handle: resetTarget?.handle ?? '' })}
        confirmLabel={t('common.reset')}
        danger
        busy={busy}
        onConfirm={() => void handleResetAccount()}
        onClose={() => setResetTarget(null)}
      />

      <Modal
        open={rangeTarget !== null}
        title={t('accounts.rangeTitle', { handle: rangeTarget?.handle ?? '' })}
        description={t('accounts.rangeDesc')}
        onClose={() => !busy && setRangeTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="button"
              onClick={() => setRangeTarget(null)}
              disabled={busy}
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => void handleRangeSubmit()}
              disabled={busy}
            >
              {t('accounts.rangeSubmit')}
            </button>
          </>
        }
      >
        <div className="settings-fields-grid" style={{ marginTop: 12 }}>
          <label className="settings-field">
            <span>{t('add.rowStart')}</span>
            <input
              type="text"
              value={rangeStart}
              onChange={(e) => setRangeStart(e.target.value)}
              placeholder="2026-08-01"
            />
          </label>
          <label className="settings-field">
            <span>{t('add.rowEnd')}</span>
            <input
              type="text"
              value={rangeEnd}
              onChange={(e) => setRangeEnd(e.target.value)}
              placeholder="2026-08-31"
            />
          </label>
          <label className="settings-field">
            <span>{t('add.rowTimezone')}</span>
            <select value={rangeTz} onChange={(e) => setRangeTz(e.target.value)}>
              {COMMON_TIMEZONES.map((tz) => (
                <option key={tz} value={tz}>
                  {tz}
                </option>
              ))}
            </select>
          </label>
        </div>
        <p className="muted" style={{ marginTop: 10 }}>
          {t('add.rangeHint')}
        </p>
      </Modal>
    </div>
  );
}
